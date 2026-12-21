import type { StoredEvent } from "@syncmesh/engine";
import type { Change, SyncEvent } from "@syncmesh/kernel";

import { eventId } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity, issueBlank, signEvent } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { EngineError } from "../errors.js";

import { tableDigests } from "../digest.js";
import { createEngine } from "../engine.js";
import { createMemoryEventStore } from "../store.js";
import { CREATE, NOTES, column, fakeClock, hlcAt, key, row, seq } from "./fixtures.js";

/**
 * A blank (plan/api-redesign.md, 15.0 part 3) as an engine takes one: believed from the key
 * holder alone, stored at the id of the event it rules out, counted as held, and, on a device
 * that had folded that event, taking the event and what it wrote back out.
 */
const HOLDER = createIdentity(seed(1)).unwrap();
const ADA = createIdentity(seed(2)).unwrap();
const BOB = createIdentity(seed(3)).unwrap();
const STRANGER = createIdentity(seed(4)).unwrap();

const write = (
  author: typeof ADA,
  n: number,
  ms: number,
  changes: readonly Change[],
): StoredEvent => {
  const event: SyncEvent = {
    v: 1,
    id: eventId(author.peerId, seq(n)),
    peerId: author.peerId,
    seqNum: seq(n),
    hlc: hlcAt(ms),
    procedure: CREATE,
    changes,
  };
  const { core, sig } = signEvent(event, author);
  return { event, core, sig };
};

const insert = (id: string, values: Record<string, string>): Change => ({
  kind: "insert",
  table: NOTES,
  key: key(id),
  row: row({ id, ...values }),
});
const update = (id: string, values: Record<string, string>): Change => ({
  kind: "update",
  table: NOTES,
  key: key(id),
  patch: row(values),
});

const blankOf = (entry: StoredEvent, by = HOLDER): StoredEvent => {
  const { event, core, sig } = issueBlank(by, entry.event, {
    reason: "refused",
    tag: "NotAllowed",
  });
  return { event, core, sig };
};

const device = (n: number, keyHolder: typeof HOLDER | "none" = HOLDER) => {
  const errors: EngineError[] = [];
  const store = createMemoryEventStore();
  const engine = createEngine({
    peerId: createIdentity(seed(10 + n)).unwrap().peerId,
    clock: fakeClock(50),
    store,
    ...(keyHolder !== "none" && { keyHolder: keyHolder.peerId }),
    onError: (error) => errors.push(error),
  });
  return { engine, store, errors };
};

const body = (engine: ReturnType<typeof device>["engine"], id: string) =>
  engine.row(NOTES, key(id))?.get(column("body"));
const digest = (engine: ReturnType<typeof device>["engine"]) =>
  [...tableDigests(engine.state())].map(([table, sum]) => `${table}:${sum}`).join();

describe("a blank, as an engine takes it", () => {
  test("is stored in the event's place, counted as held, and handed on as it was signed", async () => {
    const { engine, store } = device(1);
    const first = write(ADA, 1, 100, [insert("n1", { body: "one" })]);
    const refused = write(ADA, 2, 110, [update("n1", { body: "not allowed" })]);
    const third = write(ADA, 3, 120, [insert("n3", { body: "three" })]);
    const blank = blankOf(refused);
    const report = (await engine.receiveJudged([first, blank, third])).unwrap();
    expect(report.stored).toHaveLength(3);
    // the run passes the blank: a position never stops below it
    expect(Number(engine.coverage().synced.get(ADA.peerId))).toBe(3);
    expect(body(engine, "n1")).toBe("one");
    const held = (await store.allSince(new Map())).unwrap();
    expect(held.map(({ event }) => event.blank?.tag)).toEqual([undefined, "NotAllowed", undefined]);
    expect(held[1]?.core).toEqual(blank.core);
    expect(held[1]?.sig).toEqual(blank.sig);
    expect((await engine.blanksBy(ADA.peerId)).unwrap().map(({ event }) => event.id)).toEqual([
      refused.event.id,
    ]);
    // the write it rules out is never taken afterwards: the id is held
    const late = (await engine.receiveJudged([refused])).unwrap();
    expect(late.stored).toEqual([]);
    expect(body(engine, "n1")).toBe("one");
  });

  test("displaces an event this device folded: the event leaves the log and its values the row", async () => {
    const { engine, store } = device(2);
    const gone: StoredEvent[] = [];
    engine.onDisplaced((entries) => gone.push(...entries));
    const first = write(ADA, 1, 100, [insert("n1", { body: "one", title: "kept" })]);
    const refused = write(BOB, 1, 110, [update("n1", { body: "overwritten" })]);
    (await engine.receiveJudged([first, refused])).unwrap();
    expect(body(engine, "n1")).toBe("overwritten");
    (await engine.receiveJudged([blankOf(refused)])).unwrap();
    // the value the refused write overwrote is back, from the event still held for the row
    expect(body(engine, "n1")).toBe("one");
    expect(gone.map(({ event }) => event.id)).toEqual([refused.event.id]);
    const held = (await store.all()).unwrap();
    expect(
      held.filter(({ event }) => event.peerId === BOB.peerId).map((e) => e.event.blank?.reason),
    ).toEqual(["refused"]);
    expect(Number(engine.coverage().synced.get(BOB.peerId))).toBe(1);
  });

  test("a refused insert leaves no row behind, as on a device that never saw it", async () => {
    const applied = device(3);
    const never = device(4);
    const refused = write(BOB, 1, 110, [insert("n9", { body: "refused" })]);
    (await applied.engine.receiveJudged([refused])).unwrap();
    expect(body(applied.engine, "n9")).toBe("refused");
    for (const each of [applied, never])
      (await each.engine.receiveJudged([blankOf(refused)])).unwrap();
    expect(applied.engine.row(NOTES, key("n9"))).toBeUndefined();
    expect(digest(applied.engine)).toBe(digest(never.engine));
  });

  test("a forged blank is dropped and said: signed by a stranger, by its own author, or with no key holder", async () => {
    const refused = write(ADA, 1, 100, [insert("n1", { body: "mine" })]);
    for (const [signer, keyHolder] of [
      [STRANGER, HOLDER],
      [ADA, HOLDER],
      [HOLDER, "none"],
    ] as const) {
      const { engine, errors } = device(5, keyHolder);
      (await engine.receiveJudged([refused])).unwrap();
      const report = (await engine.receiveJudged([blankOf(refused, signer)])).unwrap();
      expect(report.stored).toEqual([]);
      expect(body(engine, "n1")).toBe("mine");
      expect(errors.map((error) => error._tag)).toEqual(["BlankRefused"]);
    }
  });

  test("a blank given twice is taken once", async () => {
    const { engine, store } = device(6);
    const refused = write(ADA, 1, 100, [insert("n1", { body: "mine" })]);
    const blank = blankOf(refused);
    (await engine.receiveJudged([refused])).unwrap();
    expect((await engine.receiveJudged([blank])).unwrap().stored).toHaveLength(1);
    expect((await engine.receiveJudged([blank])).unwrap().stored).toEqual([]);
    expect((await store.all()).unwrap()).toHaveLength(1);
  });

  test("every order of arrival ends in the same rows on a device that folded the blanked write and one that never saw it", async () => {
    const events = [
      write(ADA, 1, 100, [insert("n1", { body: "a1", title: "t1" })]),
      write(BOB, 1, 105, [insert("n2", { body: "b1" })]),
      // refused: it overwrites a value and inserts a row in one write
      write(BOB, 2, 110, [update("n1", { body: "b2" }), insert("n3", { body: "b2" })]),
      write(ADA, 2, 115, [update("n1", { title: "t2" })]),
      write(BOB, 3, 120, [update("n2", { body: "b3" }), update("n1", { body: "b3" })]),
    ];
    const refused = events[2];
    if (refused === undefined) throw new Error("fixture: no refused write");
    const blank = blankOf(refused);
    const without = events.filter((entry) => entry !== refused);
    const reference = device(7);
    (await reference.engine.receiveJudged([...without, blank])).unwrap();
    const expected = digest(reference.engine);

    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray([...events, blank], { minLength: events.length + 1 }),
        fc.boolean(),
        async (order, sawIt) => {
          const { engine } = device(8);
          for (const entry of order) {
            // a device that never saw the refused write is never sent it: only its blank
            if (entry === refused && !sawIt) continue;
            (await engine.receiveJudged([entry])).unwrap();
          }
          expect(digest(engine)).toBe(expected);
          expect(body(engine, "n1")).toBe("b3");
          expect(engine.row(NOTES, key("n3"))).toBeUndefined();
        },
      ),
      { numRuns: 200 },
    );
  });
});
