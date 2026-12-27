import type { Procedure, RowKey, SyncEvent } from "@syncmesh/kernel";
import type { Identity } from "@syncmesh/wire";

import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { revokeDevice } from "@syncmesh/engine";
import { createHlc, eventId, parsePartitionKey, parseSeqNum } from "@syncmesh/kernel";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, signEvent } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { openOneCopy } from "../one-copy.js";

const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: partition("org", { roles: ranked("admin", "member") }),
      allow: ({ role }) => ({ $default: role("member") }),
    },
  },
});
const { name: NOTES, columnNames } = schema.tables.notes;
const [SERVER, BEN, CAROL] = [61, 62, 63].map((n) => new Uint8Array(32).fill(n));
const device = (seed: Uint8Array | undefined) =>
  createIdentity(seed ?? new Uint8Array(32)).unwrap();
const [server, ben, carol] = [device(SERVER), device(BEN), device(CAROL)];
const ACME = parsePartitionKey("org:acme").unwrap();
const HOUR = Temporal.Duration.from({ hours: 1 });

/** An edit that names a write of Carol's nobody made: it waits, whoever's access stands behind it. */
const edit = (author: Identity, n: number) => {
  const seqNum = parseSeqNum(n).unwrap();
  const event: SyncEvent = {
    v: 1,
    id: eventId(author.peerId, seqNum),
    peerId: author.peerId,
    seqNum,
    hlc: createHlc(Temporal.Now.instant().epochMilliseconds, 0),
    // SAFETY: fixture names; naming rules are not under test
    procedure: "notes.edit" as Procedure,
    partition: ACME,
    basis: [{ peerId: carol.peerId, seqNum: parseSeqNum(99).unwrap(), hash: new Uint8Array(32) }],
    changes: [
      {
        kind: "update",
        table: NOTES,
        // SAFETY: as above
        key: `never-${String(n)}` as RowKey,
        patch: new Map([[columnNames.body, "x"]]),
      },
    ],
  };
  const { core, sig } = signEvent(event, author);
  return { event, core, sig };
};

test("a removed member's waiting writes are in no organization's budget, unless a member brings them", async () => {
  const driver = bunSqliteDriver(":memory:");
  const trust = { issuer: server.peerId, issuerKey: server, authority: server.peerId };
  const storage = sqlite({ driver, oneCopy: true });
  const mesh = (
    await createMesh({ schema, identity: server, storage, trust, server: true })
  ).unwrap();
  const issue = (to: Identity, account: string) =>
    mesh.grants
      .issue({ account, device: to.peerId, role: "member", partitions: [ACME], validFor: HOUR })
      .unwrap();
  issue(server, "server");
  issue(ben, "ben");
  issue(carol, "carol");
  const oneCopy = await openOneCopy({
    driver,
    engine: mesh.engine,
    log: mesh.engine.log,
    identity: server,
    grants: mesh.grants,
    issues: true,
    now: () => Temporal.Now.instant(),
  });
  const { store } = await oneCopy.openRoomStore(String(ACME));
  const waiting = () => oneCopy.kept.counts().get(String(ACME))?.events ?? 0;
  const take = async (entry: ReturnType<typeof edit>, seat: Identity) => {
    const taken = await store.append(entry, {
      seat: seat.peerId,
      partitions: seat === carol ? [ACME] : [],
    });
    expect(taken.isErr()).toBe(true);
    expect(oneCopy.kept.has(entry.event.id)).toBe(true);
  };
  await take(edit(ben, 1), ben);
  expect(waiting()).toBe(1);

  // the end is a row the log holds at once; his grant says so only when it is signed again
  (
    await revokeDevice(mesh.engine, { device: ben.peerId, partition: ACME, reason: "left" })
  ).unwrap();
  await take(edit(ben, 2), ben);
  expect(waiting()).toBe(1);
  // carried by a member, a write of his is hers to answer for
  await take(edit(ben, 3), carol);
  expect(waiting()).toBe(2);
  oneCopy.close();
  await mesh.stop();
});
