import type { MergeSpec } from "@syncmesh/kernel";

import { counterValue } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { StoredEvent } from "../store.js";

import { openEngine } from "../boot.js";
import { createEngine } from "../engine.js";
import { createMemoryStateStore } from "../state-store.js";
import { StoreFailure, createMemoryEventStore } from "../store.js";
import {
  ADA,
  BOB,
  HOLDER,
  ruleOut,
  body,
  digest,
  insert,
  remove,
  update,
  write,
} from "./blank-fixtures.js";
import { NOTES, column, fakeClock, key } from "./fixtures.js";

/**
 * What a blank takes out of the rows (plan/api-redesign.md, 15.0 part 3), on every kind of device
 * that can be handed one: it folded the write, never saw it, was handed the blank first, compacted
 * the write away, or took its rows from a peer that had folded it. Each ends with the rows of a
 * device that never saw the write.
 */
const VIEWS = column("views");
const COUNTER: MergeSpec = new Map([[NOTES, new Map([[VIEWS, "counter" as const]])]]);
const LATER = Temporal.Instant.fromEpochMilliseconds(10 * 60 * 60 * 1000);

const device = (n: number) =>
  createEngine({
    peerId: createIdentity(seed(10 + n)).unwrap().peerId,
    clock: fakeClock(50),
    store: createMemoryEventStore(),
    stateStore: createMemoryStateStore(),
    keyHolder: HOLDER.peerId,
    merge: COUNTER,
  });
type Device = ReturnType<typeof device>;

const views = (engine: Device, id = "n1") => {
  const held = engine.row(NOTES, key(id))?.get(VIEWS);
  return held === undefined ? 0 : counterValue(held);
};
const bump = (id: string, by: number) => update(id, { views: { "+": by } });
const take = async (engine: Device, entries: readonly StoredEvent[]) =>
  void (await engine.receiveJudged(entries)).unwrap();
/** The key holder's records for the rows a blank names: as a device that never saw the write keeps them. */
const holderRows = (holder: Device, blank: StoredEvent) =>
  (blank.event.blank?.touched ?? []).flatMap(([table, k]) =>
    holder.rowRecords(table, [k]).map((row) => ({ table, ...row })),
  );
/** Every counted peer says it holds everything, the key holder too; then the log is compacted. */
const compacted = async (engine: Device) => {
  engine.acknowledge(HOLDER.peerId, (await engine.cursors()).unwrap(), LATER);
  return (await engine.compact({ now: LATER })).unwrap();
};

const first = write(ADA, 1, 100, [insert("n1", { body: "one" })]);
const refused = write(BOB, 1, 110, [
  update("n1", { body: "refused value" }),
  insert("n9", { body: "a refused row" }),
]);
const blank = ruleOut(refused);
const never = async (events: readonly StoredEvent[] = [first, blank]) => {
  const engine = device(1);
  await take(engine, events);
  return engine;
};

describe("a blank removes what its write left, whether or not the log still holds the write", () => {
  test("a device that compacted the refused write before its blank arrived", async () => {
    const reference = await never();
    const engine = device(2);
    await take(engine, [first, refused]);
    expect((await compacted(engine)).removed).toBe(2);
    await take(engine, [blank]);
    // by the blank's own stamp: the refused value is out before any row of the key holder's arrives
    expect(body(engine, "n1")).toBeUndefined();
    expect(engine.row(NOTES, key("n9"))).toBeUndefined();
    (await engine.takeBlankRows(holderRows(reference, blank))).unwrap();
    expect(body(engine, "n1")).toBe("one");
    expect(digest(engine)).toBe(digest(reference));
  });

  test("a device that took its rows from a peer which had folded the refused write", async () => {
    const reference = await never();
    const peer = device(3);
    await take(peer, [first, refused]);
    const engine = device(4);
    const rows = peer
      .rowRecords(NOTES, [key("n1"), key("n9")])
      .map((r) => ({ table: NOTES, ...r }));
    (await engine.installSnapshot({ rows, coverage: peer.coverage() })).unwrap();
    expect(body(engine, "n1")).toBe("refused value");
    await take(engine, [blank]);
    (await engine.takeBlankRows(holderRows(reference, blank))).unwrap();
    expect(body(engine, "n1")).toBe("one");
    expect(engine.row(NOTES, key("n9"))).toBeUndefined();
    expect(digest(engine)).toBe(digest(reference));
  });

  test("a device handed the blank first is not given the write back by a peer's rows", async () => {
    const reference = await never();
    const peer = device(5);
    await take(peer, [first, refused]);
    const engine = device(6);
    await take(engine, [first, blank]);
    // a snapshot and a repair, both from a peer that has not been handed the blank
    const rows = peer.rowRecords(NOTES, [key("n1"), key("n9")]);
    (
      await engine.installSnapshot({
        rows: rows.map((r) => ({ table: NOTES, ...r })),
        coverage: { synced: new Map(), local: new Map() },
      })
    ).unwrap();
    (await engine.repairRows(NOTES, rows)).unwrap();
    expect(body(engine, "n1")).toBe("one");
    expect(engine.row(NOTES, key("n9"))).toBeUndefined();
    expect(digest(engine)).toBe(digest(reference));
  });

  test("a failed blank lookup stops a peer repair and snapshot before rows or coverage change", async () => {
    const peer = device(5);
    await take(peer, [first, refused]);
    const store = createMemoryEventStore();
    (await store.append(blank)).unwrap();
    const failure = new StoreFailure({ message: "cannot read blanks" });
    let broken = true;
    const engine = createEngine({
      peerId: BOB.peerId,
      clock: fakeClock(50),
      store: { ...store, all: async () => (broken ? Result.err(failure) : store.all()) },
      keyHolder: HOLDER.peerId,
    });
    const rows = peer.rowRecords(NOTES, [key("n1"), key("n9")]);
    const snapshot = peer.snapshot();
    const repaired = await engine.repairRows(NOTES, rows);
    const installed = await engine.installSnapshot(snapshot);
    expect(repaired.isErr() && repaired.error).toBe(failure);
    expect(installed.isErr() && installed.error).toBe(failure);
    expect(engine.state().size).toBe(0);
    expect(engine.coverage().synced.size).toBe(0);
    broken = false;
    (await engine.installSnapshot(snapshot)).unwrap();
    expect(engine.row(NOTES, key("n9"))).toBeUndefined();
    expect(Number(engine.coverage().synced.get(ADA.peerId))).toBe(1);
  });

  test("a refused delete: the row and the cells the delete took are back", async () => {
    const gone = write(BOB, 1, 110, [remove("n1")]);
    const reference = await never([first, ruleOut(gone)]);
    const applied = device(7);
    await take(applied, [first, gone]);
    expect(applied.row(NOTES, key("n1"))).toBeUndefined();
    await take(applied, [ruleOut(gone)]);
    expect(body(applied, "n1")).toBe("one");
    expect(digest(applied)).toBe(digest(reference));
    // and where the log no longer held the insert either: from the key holder's record
    const short = device(8);
    await take(short, [first, gone]);
    await compacted(short);
    await take(short, [ruleOut(gone)]);
    (await short.takeBlankRows(holderRows(reference, ruleOut(gone)))).unwrap();
    expect(body(short, "n1")).toBe("one");
    expect(digest(short)).toBe(digest(reference));
  });
});

describe("a blank on a row with a counter column", () => {
  const events = [
    write(ADA, 1, 100, [insert("n1", { body: "one" })]),
    write(ADA, 2, 105, [bump("n1", 1)]),
    write(ADA, 3, 110, [bump("n1", 1)]),
  ];

  test("a refused edit of another column leaves every kept increment counted once", async () => {
    const edit = write(BOB, 1, 120, [update("n1", { body: "not allowed" })]);
    const reference = await never([...events, ruleOut(edit)]);
    const applied = device(2);
    await take(applied, [...events, edit]);
    await take(applied, [ruleOut(edit)]);
    expect(views(applied)).toBe(2);
    expect(digest(applied)).toBe(digest(reference));
  });

  test("a refused increment comes out alone: the latest write of the cell, or one between two kept", async () => {
    for (const at of [108, 130]) {
      const counted = write(BOB, 1, at, [bump("n1", 5)]);
      const reference = await never([...events, ruleOut(counted)]);
      const applied = device(3);
      await take(applied, [...events.slice(0, 2), counted, ...events.slice(2)]);
      expect(views(applied)).toBe(7);
      await take(applied, [ruleOut(counted)]);
      expect(views(applied)).toBe(2);
      expect(digest(applied)).toBe(digest(reference));
    }
  });

  test("a refused decrement, and two increments in one refused write", async () => {
    for (const changes of [[bump("n1", -3)], [bump("n1", 2), bump("n1", 4)]]) {
      const counted = write(BOB, 1, 130, changes);
      const reference = await never([...events, ruleOut(counted)]);
      const applied = device(4);
      await take(applied, [...events, counted]);
      await take(applied, [ruleOut(counted)]);
      expect(views(applied)).toBe(2);
      expect(digest(applied)).toBe(digest(reference));
    }
  });

  test("a refused insert that started the counter leaves no row", async () => {
    const started = write(BOB, 1, 90, [insert("n5", { views: { "+": 3 } })]);
    const reference = await never([ruleOut(started)]);
    const applied = device(5);
    await take(applied, [started]);
    expect(views(applied, "n5")).toBe(3);
    await take(applied, [ruleOut(started)]);
    expect(applied.row(NOTES, key("n5"))).toBeUndefined();
    expect(digest(applied)).toBe(digest(reference));
  });

  test("a blank removes a compacted increment before the key holder sends rows", async () => {
    const counted = write(BOB, 1, 108, [bump("n1", 5)]);
    const kept = write(BOB, 2, 125, [bump("n1", 2)]);
    const reference = await never([...events, ruleOut(counted), kept]);
    const short = device(6);
    await take(short, [...events, counted, kept]);
    await compacted(short);
    await take(short, [ruleOut(counted)]);
    expect(digest(short)).toBe(digest(reference));
    (await short.takeBlankRows(holderRows(reference, ruleOut(counted)))).unwrap();
    expect(views(short)).toBe(4);
    expect(digest(short)).toBe(digest(reference));
  });

  test("legacy totals cannot overlap local increments or advance coverage", async () => {
    const peer = await never(events);
    const rows = peer.snapshot().rows.map(({ table, key, record }) => {
      const cell = record.cells.get(VIEWS);
      if (cell === undefined) throw new Error("expected a counter");
      const value = { p: { [ADA.peerId]: 2 }, n: {} };
      const cells = new Map(record.cells).set(VIEWS, { ...cell, value });
      return { table, key, record: { ...record, cells } };
    });
    const engine = device(7);
    await take(engine, events.slice(0, 2));
    expect((await engine.repairRows(NOTES, rows)).isErr()).toBe(true);
    expect((await engine.installSnapshot({ rows, coverage: peer.coverage() })).isErr()).toBe(true);
    expect(views(engine)).toBe(1);
    expect(engine.coverage().synced.get(ADA.peerId)).toBe(events[1]?.event.seqNum);
    const stateStore = createMemoryStateStore();
    (await stateStore.commit(rows, peer.coverage())).unwrap();
    const opened = await openEngine({
      peerId: BOB.peerId,
      clock: fakeClock(50),
      store: createMemoryEventStore(),
      stateStore,
      merge: COUNTER,
    });
    expect(opened.isErr()).toBe(true);
    expect((await stateStore.isEmpty()).unwrap()).toBe(false);
  });

  test("a stale repair cannot restore a refused increment", async () => {
    const counted = write(BOB, 1, 108, [bump("n1", 5)]);
    const reference = await never([...events, ruleOut(counted)]);
    const peer = device(7);
    await take(peer, [...events, counted]);
    const engine = device(8);
    await take(engine, [...events, ruleOut(counted)]);
    (await engine.repairRows(NOTES, peer.rowRecords(NOTES, [key("n1")]))).unwrap();
    expect(views(engine)).toBe(2);
    expect(digest(engine)).toBe(digest(reference));
  });

  test("a stale snapshot and an older holder row preserve later offline changes by the same author", async () => {
    const refused = write(BOB, 1, 120, [bump("n1", 5), bump("n1", -2)]);
    const kept = write(BOB, 2, 130, [bump("n1", 2), bump("n1", 2), bump("n1", -1)]);
    const blank = ruleOut(refused);
    const holder = await never([...events, blank]);
    const reference = await never([...events, blank, kept]);
    const stale = device(7);
    await take(stale, [...events, refused, kept]);
    expect(views(stale)).toBe(8);
    for (const before of [true, false]) {
      const engine = device(8);
      if (before) (await engine.installSnapshot(stale.snapshot())).unwrap();
      await take(engine, [blank]);
      (await engine.installSnapshot(stale.snapshot())).unwrap();
      (await engine.takeBlankRows(holderRows(holder, blank))).unwrap();
      (await engine.repairRows(NOTES, stale.rowRecords(NOTES, [key("n1")]))).unwrap();
      expect(views(engine)).toBe(5);
      expect(digest(engine)).toBe(digest(reference));
    }
  });

  test("compaction leaves a hole for a withheld increment, counted once on repair and replay", async () => {
    const refused = write(BOB, 1, 120, [bump("n1", 5)]);
    const withheld = write(BOB, 2, 130, [bump("n1", -1)]);
    const later = write(BOB, 3, 140, [bump("n1", 2)]);
    const engine = device(8);
    await take(engine, [...events, ruleOut(refused)]);
    engine.adoptCoverage({
      synced: new Map([[BOB.peerId, withheld.event.seqNum]]),
      local: new Map(),
    });
    await take(engine, [later]);
    expect((await compacted(engine)).floor.synced.get(BOB.peerId)).toBe(later.event.seqNum);
    const stale = device(9);
    await take(stale, [...events, refused, withheld, later]);
    (await engine.repairRows(NOTES, stale.rowRecords(NOTES, [key("n1")]))).unwrap();
    expect(views(engine)).toBe(3);
    await take(engine, [withheld]);
    expect(views(engine)).toBe(3);
    expect(digest(engine)).toBe(
      digest(await never([...events, ruleOut(refused), withheld, later])),
    );
  });

  test("after compaction and restart a stale repair contributes only new increments", async () => {
    const counted = write(BOB, 1, 120, [bump("n1", 5)]);
    const kept = write(BOB, 2, 130, [bump("n1", -1)]);
    const options = {
      peerId: createIdentity(seed(50)).unwrap().peerId,
      clock: fakeClock(50),
      store: createMemoryEventStore(),
      stateStore: createMemoryStateStore(),
      keyHolder: HOLDER.peerId,
      merge: COUNTER,
    };
    const engine = createEngine(options);
    await take(engine, [...events, ruleOut(counted)]);
    await compacted(engine);
    const reopened = (await openEngine(options)).unwrap();
    const stale = device(9);
    await take(stale, [...events, counted, kept]);
    (await reopened.repairRows(NOTES, stale.rowRecords(NOTES, [key("n1")]))).unwrap();
    expect(views(reopened)).toBe(1);
    expect(digest(reopened)).toBe(digest(await never([...events, ruleOut(counted), kept])));
  });
});

describe("every kind of device ends with the rows of one that never saw the refused write", () => {
  const events = [
    write(ADA, 1, 100, [insert("n1", { body: "a1", title: "t1" }), bump("n1", 1)]),
    write(BOB, 1, 105, [insert("n2", { body: "b1" })]),
    // refused: it overwrites a value, counts, deletes a row and inserts one, in one write
    write(BOB, 2, 110, [
      update("n1", { body: "b2" }),
      bump("n1", 5),
      remove("n2"),
      insert("n3", { body: "b2" }),
    ]),
    write(ADA, 2, 115, [update("n1", { title: "t2" }), bump("n1", 1)]),
    write(BOB, 3, 120, [update("n2", { body: "b3" })]),
  ];
  const [, , ruled] = events;
  if (ruled === undefined) throw new Error("fixture: no refused write");
  const ruling = ruleOut(ruled);
  const without = events.filter((entry) => entry !== ruled);
  const kinds = ["folded", "never", "compacted", "adopted", "adopted-after"] as const;

  test("in every order of arrival", async () => {
    const reference = await never([...without, ruling]);
    const expected = digest(reference);
    const holders = holderRows(reference, ruling);
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray([...events, ruling], { minLength: events.length + 1 }),
        fc.constantFrom(...kinds),
        async (order, kind) => {
          const engine = device(8);
          if (kind === "folded" || kind === "never") {
            // "folded" covers the blank before the write too: the write is then never taken
            for (const entry of order)
              if (entry !== ruled || kind === "folded") await take(engine, [entry]);
          } else if (kind === "compacted") {
            for (const entry of order) if (entry !== ruling) await take(engine, [entry]);
            await compacted(engine);
            await take(engine, [ruling]);
          } else {
            // rows from a peer that folded the write and holds no blank of it
            const peer = device(9);
            for (const entry of order) if (entry !== ruling) await take(peer, [entry]);
            const rows = ["n1", "n2", "n3"].flatMap((id) =>
              peer.rowRecords(NOTES, [key(id)]).map((row) => ({ table: NOTES, ...row })),
            );
            const adopt = () => engine.installSnapshot({ rows, coverage: peer.coverage() });
            if (kind === "adopted") (await adopt()).unwrap();
            await take(engine, [ruling]);
            if (kind === "adopted-after") (await adopt()).unwrap();
          }
          // the key holder's rows come with its blank, on every kind of device alike
          (await engine.takeBlankRows(holders)).unwrap();
          expect(body(engine, "n1")).toBe("a1");
          expect(body(engine, "n2")).toBe("b3");
          expect(engine.row(NOTES, key("n3"))).toBeUndefined();
          expect(views(engine)).toBe(2);
          expect(digest(engine)).toBe(expected);
        },
      ),
      { numRuns: 300 },
    );
  });
});
