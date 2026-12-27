import type { ColumnName, PartitionKey, PeerId, RowKey, SeqNum } from "@syncmesh/kernel";
import type { Identity } from "@syncmesh/wire";

import { MAX_BASIS, eventId } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Result } from "@syncmesh/result";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import {
  contentHash,
  createGrantRegistry,
  createIdentity,
  encodeEventCore,
  issueGrant,
  signEvent,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { EngineOptions } from "../options.js";
import type { StoredEvent } from "../store.js";

import { createEngine } from "../engine.js";
import { createMemoryStateStore } from "../state-store.js";
import { StoreFailure, createMemoryEventStore } from "../store.js";
import { createValidator } from "../validate.js";
import { CREATE, NOTES, column, fakeClock, key, row, seq } from "./fixtures.js";

/**
 * What a write says it rests on (D53): the events that wrote the cells its permission was read
 * from, kept small, and never a reason for the write to fail.
 */
const org = partition("org", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text(), ownerId: t.text() },
      partition: org,
      allow: ({ owner, role, any }) => ({
        $default: any(owner("ownerId"), role("admin")),
        read: role("member"),
      }),
    },
  },
});
const T0 = Temporal.Instant.fromEpochMilliseconds(100);
const SERVER = createIdentity(seed(90)).unwrap();
const ADA = createIdentity(seed(61)).unwrap();
const BOB = createIdentity(seed(62)).unwrap();
// SAFETY: a fixture's partition, in the documented form
const ACME = "org:acme" as PartitionKey;
const OWNER: ColumnName = column("ownerId");
const K = key("k");

const phone = (who: Identity, role = "member", extra: Partial<EngineOptions> = {}) => {
  const grants = createGrantRegistry({ issuer: SERVER.peerId, now: () => T0 });
  for (const [device, account, as] of [
    [ADA, "ada", "member"],
    [BOB, "bob", role],
  ] as const)
    grants
      .register(
        issueGrant(SERVER, {
          account,
          device: device.peerId,
          role: as,
          partitions: [ACME],
          validFor: Temporal.Duration.from({ days: 1 }),
          now: T0,
        }),
      )
      .unwrap();
  const store = createMemoryEventStore();
  const engine = createEngine({
    peerId: who.peerId,
    clock: fakeClock(who === ADA ? 100 : 10_000),
    store,
    stateStore: createMemoryStateStore(),
    validate: createValidator({ schema, getGrant: (peer) => grants.get(peer) }),
    keyHolder: SERVER.peerId,
    ...extra,
  });
  const write = async (fn: Parameters<typeof engine.mutate>[1]): Promise<StoredEvent> => {
    const event = (await engine.mutate(CREATE, fn, { partition: ACME })).unwrap();
    const { core, sig } = signEvent(event, who);
    return { event, core, sig };
  };
  return { engine, store, write };
};

const note = (k: RowKey, owner: string) => row({ id: k, body: "first", ownerId: owner });

/** Ada's note, given to Bob, whose phone has heard both. */
const given = async (role?: string, extra?: Partial<EngineOptions>) => {
  const ada = phone(ADA);
  const made = await ada.write((tx) => tx.insert(NOTES, K, note(K, "ada")));
  const transfer = await ada.write((tx) => tx.update(NOTES, K, row({ ownerId: "bob" })));
  const bob = phone(BOB, role, extra);
  (await bob.engine.receiveBatch([made, transfer])).unwrap();
  const edit = () => bob.write((tx) => tx.update(NOTES, K, row({ body: "bob's" })));
  return { bob, transfer, edit };
};

const heardBy = (cursors: readonly (readonly [PeerId, SeqNum])[]) => new Map(cursors);

describe("the events a write says it rests on", () => {
  test("another device's transfer, by its id and its content", async () => {
    const { transfer, edit } = await given();
    const { event } = await edit();
    const hash = contentHash(transfer.core ?? new Uint8Array());
    expect(event.basis).toEqual([{ peerId: ADA.peerId, seqNum: seq(2), hash }]);
    const { basis: _, ...bare } = event;
    const added = encodeEventCore(event).byteLength - encodeEventCore(bare).byteLength;
    expect(added).toBe(72);
  });

  test("its author's own write, by its number alone; an insert rests on nothing", async () => {
    const ada = phone(ADA);
    const made = await ada.write((tx) => tx.insert(NOTES, K, note(K, "ada")));
    expect(made.event.basis).toBeUndefined();
    const { event } = await ada.write((tx) => tx.update(NOTES, K, row({ body: "again" })));
    expect(event.basis).toEqual([{ peerId: ADA.peerId, seqNum: seq(1) }]);
    const { basis: _, ...bare } = event;
    expect(encodeEventCore(event).byteLength - encodeEventCore(bare).byteLength).toBe(3);
  });

  test("nothing where the rule read no cell, and nothing the key holder counted", async () => {
    const admin = phone(BOB, "admin");
    const ada = phone(ADA);
    const made = await ada.write((tx) => tx.insert(NOTES, K, note(K, "ada")));
    (await admin.engine.receiveBatch([made])).unwrap();
    const { event } = await admin.write((tx) => tx.update(NOTES, K, row({ body: "as admin" })));
    expect(event.basis).toBeUndefined();

    const { bob, edit } = await given();
    bob.engine.acknowledge(SERVER.peerId, heardBy([[ADA.peerId, seq(1)]]), T0);
    expect((await edit()).event.basis).toHaveLength(1);
    bob.engine.acknowledge(ADA.peerId, heardBy([[ADA.peerId, seq(2)]]), T0);
    expect((await edit()).event.basis).toHaveLength(1);
    bob.engine.acknowledge(SERVER.peerId, heardBy([[ADA.peerId, seq(2)]]), T0);
    expect((await edit()).event.basis).toBeUndefined();
  });

  test("nothing on a device that knows of no key holder", async () => {
    const { edit } = await given("member", { keyHolder: undefined });
    expect((await edit()).event.basis).toBeUndefined();
  });

  test("the newest of more than one event carries", async () => {
    const ada = phone(ADA);
    const bob = phone(BOB);
    const keys = Array.from({ length: MAX_BASIS + 4 }, (_, i) => key(`k${i}`));
    const entries: StoredEvent[] = [];
    for (const k of keys)
      entries.push(await ada.write((tx) => tx.insert(NOTES, k, note(k, "ada"))));
    for (const k of keys)
      entries.push(await ada.write((tx) => tx.update(NOTES, k, row({ ownerId: "bob" }))));
    (await bob.engine.receiveBatch(entries)).unwrap();
    const { event } = await bob.write((tx) => {
      for (const k of keys) tx.update(NOTES, k, row({ body: "all at once" }));
    });
    const last = entries.length;
    expect(event.basis?.map(({ seqNum }) => Number(seqNum))).toEqual(
      Array.from({ length: MAX_BASIS }, (_, i) => last - i),
    );
  });

  test("a write over a compacted log, or one that cannot be read, is made without a reference", async () => {
    const { bob, transfer, edit } = await given();
    const all = heardBy([[ADA.peerId, seq(2)]]);
    bob.engine.acknowledge(ADA.peerId, all, T0);
    const now = T0.add({ hours: 24 * 60 });
    const compacted = (await bob.engine.compact({ now })).unwrap();
    expect(compacted.removed).toBeGreaterThan(0);
    expect((await bob.store.has(transfer.event.id)).unwrap()).toBe(false);
    const { event } = await edit();
    expect(event.basis).toBeUndefined();
    expect(bob.engine.row(NOTES, K)?.get(column("body"))).toBe("bob's");

    const store = createMemoryEventStore();
    const broken = await given("member", {
      store: {
        ...store,
        stamped: () => Promise.resolve(Result.err(new StoreFailure({ message: "no page" }))),
      },
    });
    const written = await broken.edit();
    expect(written.event.basis).toBeUndefined();
    expect(written.event.id).toBe(eventId(BOB.peerId, seq(1)));
    expect(broken.bob.engine.row(NOTES, K)?.get(OWNER)).toBe("bob");
  });
});
