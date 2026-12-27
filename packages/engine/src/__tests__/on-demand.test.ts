import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { parsePartitionKey, parseSeqNum } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant, verifyGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { AtomicStores, Engine } from "../engine.js";
import type { StateStore } from "../state-store.js";
import type { StoredEvent } from "../store.js";

import { roomRun } from "../author-runs.js";
import { openEngine } from "../boot.js";
import { createEngine } from "../engine.js";
import { RowNotHeld, TableNotHeld } from "../on-demand.js";
import { createMemoryStateStore } from "../state-store.js";
import { StoreFailure, createMemoryEventStore } from "../store.js";
import { createTurns } from "../turns.js";
import { createValidator } from "../validate.js";
import { CREATE, NOTES, PEER_A, PEER_B, column, fakeClock, key, row } from "./fixtures.js";

/**
 * An engine that loads rows on demand (plan/api-redesign.md, 15.1 part 6): what a server over a
 * database runs. It opens with no row in memory, folds a batch against the rows that batch
 * touches, and writes back what changed in the batch's own transaction.
 */
const ACME = parsePartitionKey("org:acme").unwrap();
const org = partition("org", { roles: ranked("member") });
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), title: t.text(), ownerId: t.text().nullable() },
      partition: org,
      // a rule that reads the row it lands on: only the account the row names may change it
      allow: ({ owner, role }) => ({ insert: role("member"), $default: owner("ownerId") }),
    },
  },
});
const seq = (n: number): SeqNum => parseSeqNum(n).unwrap();
const ISSUER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
const NOW = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

/** Stores in memory, the state store counting what is asked of it. */
const stores = () => {
  const events = createMemoryEventStore();
  const state = createMemoryStateStore();
  // SAFETY: an empty list of how many rows each load asked for
  const asked = { all: 0, loads: [] as number[], failCommit: false };
  const counting: StateStore = {
    ...state,
    loadAll: () => {
      asked.all += 1;
      return state.loadAll();
    },
    load: (keys) => {
      asked.loads.push([...keys.values()].reduce((n, set) => n + set.size, 0));
      return state.load?.(keys) ?? Promise.resolve(Result.ok([]));
    },
    commit: (rows, coverage) =>
      asked.failCommit
        ? Promise.resolve(Result.err(new StoreFailure({ message: "disk full" })))
        : state.commit(rows, coverage),
  };
  const atomic = <T>(fn: (scoped: AtomicStores) => Promise<T>) => fn({ events, state: counting });
  return { events, state: counting, atomic, asked };
};

const open = async (held: ReturnType<typeof stores>, peerId: PeerId = PEER_B): Promise<Engine> =>
  (
    await openEngine({
      peerId,
      clock: fakeClock(NOW.epochMilliseconds + 1_000),
      store: held.events,
      stateStore: held.state,
      atomic: held.atomic,
      rows: "on-demand",
      merge: schema.merge,
    })
  ).unwrap();

/** A device that writes notes, for the events a server receives. */
const author = () => {
  const engine = createEngine({
    peerId: PEER_A,
    clock: fakeClock(NOW.epochMilliseconds),
    store: createMemoryEventStore(),
    merge: schema.merge,
  });
  const write = async (id: string, title: string, ownerId = "acct_a"): Promise<StoredEvent> => {
    const event = (
      await engine.mutate(CREATE, (tx) => tx.insert(NOTES, key(id), row({ id, title, ownerId })), {
        partition: ACME,
      })
    ).unwrap();
    return { event, sig: new Uint8Array([1]) };
  };
  const retitle = async (id: string, title: string): Promise<StoredEvent> => {
    const event = (
      await engine.mutate(CREATE, (tx) => tx.update(NOTES, key(id), row({ title })), {
        partition: ACME,
      })
    ).unwrap();
    return { event, sig: new Uint8Array([1]) };
  };
  return { write, retitle };
};

describe("an engine that loads rows on demand", () => {
  test("opens without reading the kept rows, and holds none after a batch", async () => {
    const held = stores();
    const first = await open(held);
    const device = author();
    (
      await first.receiveBatch([await device.write("n1", "one"), await device.write("n2", "two")])
    ).unwrap();
    expect(first["~rows"]?.held()).toBe(0);

    const again = await open(held);
    expect(held.asked.all).toBe(0);
    expect(again["~rows"]?.held()).toBe(0);
    expect(again.coverage().synced.get(PEER_A)).toBe(seq(2));
    // a batch reads the rows it touches in one read; the reserved rows the ladder reads are in
    // memory already, in the few small tables an engine keeps whole
    held.asked.loads.length = 0;
    (await again.receiveBatch([await device.retitle("n1", "one again")])).unwrap();
    expect(held.asked.loads).toEqual([1]);
    expect(await again.read(() => again.row(NOTES, key("n1"))?.get(column("title")))).toBe(
      "one again",
    );
    expect(again["~rows"]?.held()).toBe(0);
  });

  test("a row that is not in memory is said, never read as absent; a table is not walked", async () => {
    const held = stores();
    const engine = await open(held);
    (await engine.receiveBatch([await author().write("n1", "one")])).unwrap();
    expect(() => engine.row(NOTES, key("n1"))).toThrow(RowNotHeld);
    expect(() => [...(engine.state().get(NOTES) ?? [])]).toThrow(TableNotHeld);
    expect(await engine.read(() => engine.row(NOTES, key("n1")) !== undefined)).toBe(true);
    expect(await engine.read(() => engine.row(NOTES, key("never")))).toBeUndefined();
  });

  test("a batch is judged against the rows it reads: an update of a row another start made", async () => {
    const held = stores();
    const grant = verifyGrant(
      issueGrant(ISSUER, {
        account: "acct_a",
        device: PEER_A,
        role: "member",
        partitions: [ACME],
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: NOW,
      }),
      ISSUER.peerId,
      NOW,
    ).unwrap();
    const judged = async (): Promise<Engine> =>
      (
        await openEngine({
          peerId: PEER_B,
          clock: fakeClock(NOW.epochMilliseconds + 1_000),
          store: held.events,
          stateStore: held.state,
          atomic: held.atomic,
          rows: "on-demand",
          merge: schema.merge,
          validate: createValidator({ schema, getGrant: () => grant }),
        })
      ).unwrap();
    const device = author();
    const first = (
      await (await judged()).receiveJudged([await device.write("n1", "one")])
    ).unwrap();
    expect(first.refused).toEqual([]);
    // a fresh start holds nothing, and still reads the row the rule is about
    const report = (
      await (await judged()).receiveJudged([await device.retitle("n1", "two")])
    ).unwrap();
    expect(report.refused.map((refusal) => refusal.reason._tag)).toEqual([]);
    expect(report.stored).toHaveLength(1);
  });

  test("a batch whose transaction does not commit leaves nothing behind in memory", async () => {
    const held = stores();
    const engine = await open(held);
    const stored: number[] = [];
    engine.onStored((entries) => void stored.push(entries.length));
    const entry = await author().write("n1", "one");
    held.asked.failCommit = true;
    const failed = await engine.receiveBatch([entry]);
    expect(failed.isErr()).toBe(true);
    // no cursor stands on an event the store did not take, no row is held, and nobody was told
    expect(engine.coverage().synced.get(PEER_A)).toBeUndefined();
    expect(engine["~rows"]?.held()).toBe(0);
    expect(stored).toEqual([]);
    held.asked.failCommit = false;
    await held.events.evict([entry.event.id]);
    expect((await engine.receiveBatch([entry])).unwrap().folded).toBe(1);
    expect(engine.coverage().synced.get(PEER_A)).toBe(seq(1));
    expect(stored).toEqual([1]);
  });
});

describe("how far an author's run goes for one reader", () => {
  test("it passes what the reader is not owed and stops below what it is", () => {
    const elsewhere = new Set([2, 5]);
    const passes = (at: SeqNum) => elsewhere.has(at);
    expect(roomRun({ cursor: seq(1), held: [seq(3), seq(4)], passes })).toBe(seq(5));
    expect(roomRun({ cursor: seq(1), held: [seq(3)], passes: () => false })).toBe(seq(1));
    expect(roomRun({ cursor: undefined, held: [], passes: () => false })).toBeUndefined();
    expect(roomRun({ cursor: undefined, held: [seq(1), seq(3)], passes })).toBe(seq(3));
  });
});

describe("turns between lanes", () => {
  test("one lane's burst does not hold another lane behind it, and bulk work goes last", async () => {
    const ran: string[] = [];
    const turns = createTurns<string, string>({
      most: 2,
      run: async (lane, items) => {
        ran.push(`${lane}:${items.join(",")}`);
        await Promise.resolve();
        return items.map((item) => item.toUpperCase());
      },
    });
    const taken = [
      turns.take("import", "i1", { bulk: true }),
      ...["a1", "a2", "a3", "a4", "a5"].map((item) => turns.take("acme", item)),
      turns.take("globex", "g1"),
    ];
    expect(turns.waiting()).toBeGreaterThan(0);
    expect(await Promise.all(taken)).toEqual(["I1", "A1", "A2", "A3", "A4", "A5", "G1"]);
    // acme's first two, then globex's one before acme's next two; the import after everything
    expect(ran).toEqual(["acme:a1,a2", "globex:g1", "acme:a3,a4", "acme:a5", "import:i1"]);
    expect(turns.waiting()).toBe(0);
  });

  test("a batch that throws is its own items' failure, and the next lane still has its turn", async () => {
    const turns = createTurns<number, number>({
      run: (lane, items) =>
        lane === "bad" ? Promise.reject(new Error("no")) : Promise.resolve(items),
    });
    const bad = turns.take("bad", 1).catch((cause: Error) => cause.message);
    const good = turns.take("good", 2);
    expect(await bad).toBe("no");
    expect(await good).toBe(2);
  });
});
