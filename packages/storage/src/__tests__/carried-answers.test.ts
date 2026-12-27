import { parseSeqNum } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueAnswer, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { carriedAnswerStore } from "../carried-answers.js";
import { openPair } from "./pair.js";

/**
 * The answers a device carries for others are kept in its database (plan/api-redesign.md, 15.0
 * part 3), bounded by count and trimmed with the history they answer for.
 */
const HOLDER = createIdentity(seed(1)).unwrap();
const ADA = createIdentity(seed(2)).unwrap();
const BOB = createIdentity(seed(3)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const seq = (n: number) => parseSeqNum(n).unwrap();

const signed = (
  author: typeof ADA,
  n: number,
  at: Temporal.Instant,
  verdict: "accepted" | "refused" = "accepted",
) => {
  const wire = issueAnswer(HOLDER, { author: author.peerId, seq: seq(n), verdict, now: at });
  return { wire, answer: verifyAnswer(wire).unwrap() };
};

const held = async (store: Awaited<ReturnType<typeof carriedAnswerStore>>) =>
  (await store.unwrap().all())
    .unwrap()
    .map((wire) => verifyAnswer(wire).unwrap())
    .map((a) => `${a.author === ADA.peerId ? "ada" : "bob"}:${String(a.seq)}:${a.verdict}`);

describe("the answers a device carries for others", () => {
  test("are there again when the database is opened again", async () => {
    const driver = await openPair();
    const first = await carriedAnswerStore(driver);
    for (const { answer, wire } of [signed(ADA, 1, T0), signed(BOB, 4, T0.add({ seconds: 1 }))])
      (await first.unwrap().keep(answer, wire)).unwrap();
    const again = await carriedAnswerStore(driver);
    expect(await held(again)).toEqual(["ada:1:accepted", "bob:4:accepted"]);
    // as signed: what an author checks is the key holder's signature over these bytes
    const [wire] = (await again.unwrap().all()).unwrap();
    expect(wire).toEqual(signed(ADA, 1, T0).wire);
  });

  test("a newer answer to the same run replaces the older, and an older one never does", async () => {
    const store = await carriedAnswerStore(await openPair());
    const older = signed(ADA, 1, T0);
    const newer = signed(ADA, 1, T0.add({ seconds: 5 }), "refused");
    (await store.unwrap().keep(older.answer, older.wire)).unwrap();
    (await store.unwrap().keep(newer.answer, newer.wire)).unwrap();
    (await store.unwrap().keep(older.answer, older.wire)).unwrap();
    expect(await held(store)).toEqual(["ada:1:refused"]);
  });

  test("the oldest go first past the bound", async () => {
    const store = await carriedAnswerStore(await openPair(), { most: 3 });
    for (let n = 1; n <= 5; n += 1) {
      const { answer, wire } = signed(ADA, n, T0.add({ seconds: n }));
      (await store.unwrap().keep(answer, wire)).unwrap();
    }
    expect(await held(store)).toEqual(["ada:3:accepted", "ada:4:accepted", "ada:5:accepted"]);
  });

  test("an answer older than the history kept is dropped when a newer one is kept", async () => {
    const keepFor = Temporal.Duration.from({ hours: 1 });
    const store = await carriedAnswerStore(await openPair(), { keepFor });
    const old = signed(ADA, 1, T0);
    const recent = signed(ADA, 2, T0.add({ minutes: 50 }));
    const now = signed(BOB, 1, T0.add({ minutes: 70 }));
    for (const { answer, wire } of [old, recent, now])
      (await store.unwrap().keep(answer, wire)).unwrap();
    expect(await held(store)).toEqual(["ada:2:accepted", "bob:1:accepted"]);
  });
});
