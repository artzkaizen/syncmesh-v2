import { seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity, signEvent } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { EngineError } from "../errors.js";

import { createEngine } from "../engine.js";
import { createMemoryEventStore } from "../store.js";
import { ADA, BOB, HOLDER, body, insert, ruleOut, update, write } from "./blank-fixtures.js";
import { fakeClock } from "./fixtures.js";

/**
 * A blank stands for one write's content (plan/api-redesign.md, 15.0 part 3). A device restored
 * from a backup numbers its next write with a number it had used before; the key holder's blank
 * of the old write under that number says nothing of the new one.
 */
const device = (n: number) => {
  const errors: EngineError[] = [];
  const store = createMemoryEventStore();
  const engine = createEngine({
    peerId: createIdentity(seed(30 + n)).unwrap().peerId,
    clock: fakeClock(50),
    store,
    keyHolder: HOLDER.peerId,
    onError: (error) => errors.push(error),
  });
  return { engine, store, errors };
};

describe("a blank and a different write under the same number", () => {
  const first = write(ADA, 1, 100, [insert("n1", { body: "one" })]);
  // the write the key holder refused, before the author's device went back to a backup
  const refused = write(BOB, 1, 110, [update("n1", { body: "not allowed" })]);
  // what the restored device wrote next, under the number it had used
  const renumbered = write(BOB, 1, 500, [insert("n2", { body: "written after the restore" })]);

  test("the new write is not taken out of the log or the rows by the old write's blank", async () => {
    const { engine, store, errors } = device(1);
    (await engine.receiveJudged([first, renumbered])).unwrap();
    const report = (await engine.receiveJudged([ruleOut(refused)])).unwrap();
    expect(report.stored).toEqual([]);
    expect(body(engine, "n2")).toBe("written after the restore");
    const held = (await store.all()).unwrap();
    expect(held.map(({ event }) => event.blank !== undefined)).toEqual([false, false]);
    expect(held[1]?.core).toEqual(renumbered.core);
    // said, not silent: the device holds another write where the key holder ruled one out
    expect(errors.map((error) => error._tag)).toEqual(["BlankRefused"]);
    expect(errors[0]?.message).toContain("another write");
  });

  test("the write the blank was made from is displaced as before", async () => {
    const { engine, store, errors } = device(2);
    (await engine.receiveJudged([first, refused])).unwrap();
    expect(body(engine, "n1")).toBe("not allowed");
    (await engine.receiveJudged([ruleOut(refused)])).unwrap();
    expect(body(engine, "n1")).toBe("one");
    expect((await store.all()).unwrap().map(({ event }) => event.blank?.tag)).toEqual([
      undefined,
      "NotAllowed",
    ]);
    expect(errors).toEqual([]);
  });

  test("a device that holds neither write stores the blank, and then takes neither write", async () => {
    const { engine, store } = device(3);
    (await engine.receiveJudged([first, ruleOut(refused)])).unwrap();
    expect(Number(engine.coverage().synced.get(BOB.peerId))).toBe(1);
    // the number is held: whichever write arrives under it afterwards is not folded
    const late = (await engine.receiveJudged([renumbered, refused])).unwrap();
    expect(late.stored).toEqual([]);
    expect(body(engine, "n2")).toBeUndefined();
    expect((await store.all()).unwrap()).toHaveLength(2);
  });

  test("offered again, the blank is refused again and the new write is still there", async () => {
    const { engine, errors } = device(4);
    (await engine.receiveJudged([first, renumbered])).unwrap();
    (await engine.receiveJudged([ruleOut(refused)])).unwrap();
    (await engine.receiveJudged([ruleOut(refused)])).unwrap();
    expect(body(engine, "n2")).toBe("written after the restore");
    expect(errors).toHaveLength(2);
  });
});

/**
 * plan/api-redesign.md, 15.0 part 1: a build that does not know a thing sets it aside. A blank
 * whose reason a later build's key holder named is a blank here too: only the reason is unread.
 */
describe("a blank with a reason this build has no name for", () => {
  /** The blank of `entry` as a later build's key holder would sign it, for a reason of its own. */
  const vetoed = (entry: ReturnType<typeof write>) => {
    const { event: made } = ruleOut(entry);
    if (made.blank === undefined) throw new Error("fixture: no blank");
    const blank = { ...made.blank, reason: "unknown" as const, named: "vetoed" };
    const { event, core, sig } = signEvent({ ...made, blank }, HOLDER);
    return { event, core, sig };
  };
  const first = write(ADA, 1, 100, [insert("n1", { body: "one" })]);
  const refused = write(BOB, 1, 110, [update("n1", { body: "not allowed" })]);
  const next = write(BOB, 2, 120, [insert("n2", { body: "two" })]);

  test("is held, lets its author's run pass, and takes the write it rules out back out", async () => {
    const { engine, store, errors } = device(5);
    (await engine.receiveJudged([first, refused])).unwrap();
    const report = (await engine.receiveJudged([vetoed(refused), next])).unwrap();
    expect(report.stored).toHaveLength(2);
    expect(body(engine, "n1")).toBe("one");
    expect(body(engine, "n2")).toBe("two");
    expect(Number(engine.coverage().synced.get(BOB.peerId))).toBe(2);
    const held = (await store.all()).unwrap().find(({ event }) => event.blank !== undefined);
    expect(held?.event.blank?.reason).toBe("unknown");
    expect(held?.event.blank?.named).toBe("vetoed");
    // handed on as the key holder signed it
    expect(held?.core).toEqual(vetoed(refused).core);
    expect(errors).toEqual([]);
  });

  test("on a device that never saw the write, it still counts as held", async () => {
    const { engine } = device(6);
    (await engine.receiveJudged([first, vetoed(refused), next])).unwrap();
    expect(Number(engine.coverage().synced.get(BOB.peerId))).toBe(2);
    expect(body(engine, "n1")).toBe("one");
  });
});
