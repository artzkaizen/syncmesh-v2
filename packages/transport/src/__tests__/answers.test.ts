import type { Answer } from "@syncmesh/wire";

import { parseSeqNum } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity, issueAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { CarriedAnswers } from "../answers.js";

import { createAnswerCarrier } from "../answers.js";
import { T0 } from "./fixtures.js";

/**
 * A device carries the key holder's answers to other devices' writes (plan/api-redesign.md, 15.0
 * part 3). What it carries is written to its record as it is taken, and read back when the
 * device starts again: an author with no path to the key holder still learns its answer from a
 * carrier that restarted on the way.
 */
const HOLDER = createIdentity(seed(1)).unwrap();
const SELF = createIdentity(seed(2)).unwrap();
const ADA = createIdentity(seed(3)).unwrap();
const STRANGER = createIdentity(seed(4)).unwrap();
const seq = (n: number) => parseSeqNum(n).unwrap();

const signed = (
  author: typeof ADA,
  n: number,
  ms = 0,
  by = HOLDER,
  verdict = "accepted" as const,
) =>
  issueAnswer(by, {
    author: author.peerId,
    seq: seq(n),
    verdict,
    now: T0.add({ milliseconds: ms }),
  });

/** A record that outlives the carrier over it, as a device's database does. */
const record = () => {
  const rows = new Map<string, Uint8Array>();
  const kept: CarriedAnswers = {
    keep: (answer, wire) => void rows.set(`${answer.author}:${String(answer.seq)}`, wire),
    all: () => Promise.resolve([...rows.values()]),
  };
  return { kept, rows };
};

const carrier = (kept?: CarriedAnswers) => {
  const own: Answer[] = [];
  const answers = createAnswerCarrier({
    self: SELF.peerId,
    keyHolder: HOLDER.peerId,
    onAnswer: (answer) => void own.push(answer),
    ...(kept !== undefined && { kept }),
  });
  return { answers, own };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the answers a device carries for others", () => {
  test("are carried again by a device that restarted", async () => {
    const { kept } = record();
    const first = carrier(kept);
    const wire = signed(ADA, 3);
    expect(first.answers.take(wire)).toBeUndefined();
    expect(first.answers.carried(ADA.peerId)).toEqual([wire]);
    // the device stops; nothing of the carrier is left but its record
    const again = carrier(kept);
    await settle();
    expect(again.answers.carried(ADA.peerId)).toEqual([wire]);
  });

  test("with no record, a restart carries nothing: what it was before", async () => {
    const first = carrier();
    first.answers.take(signed(ADA, 3));
    const again = carrier();
    await settle();
    expect(again.answers.carried(ADA.peerId)).toEqual([]);
  });

  test("an answer to this device's own write is handed on and never recorded as carried", () => {
    const { kept, rows } = record();
    const { answers, own } = carrier(kept);
    answers.take(signed(SELF, 1));
    expect(own).toHaveLength(1);
    expect(rows.size).toBe(0);
  });

  test("an answer the key holder did not sign is neither carried nor recorded", () => {
    const { kept, rows } = record();
    const { answers } = carrier(kept);
    expect(answers.take(signed(ADA, 1, 0, STRANGER))).toContain("not this device's key holder");
    expect(answers.carried(ADA.peerId)).toEqual([]);
    expect(rows.size).toBe(0);
  });

  test("what a link said since the restart stands over an older answer read back from the record", async () => {
    const { kept } = record();
    carrier(kept).answers.take(signed(ADA, 3, 0));
    const again = carrier(kept);
    // said on a link before the record was read back
    const newer = signed(ADA, 3, 500);
    again.answers.take(newer);
    await settle();
    expect(again.answers.carried(ADA.peerId)).toEqual([newer]);
  });

  test("a record that holds another key holder's answer, or this device's own, carries neither", async () => {
    const { kept, rows } = record();
    rows.set("forged", signed(ADA, 1, 0, STRANGER));
    rows.set("own", signed(SELF, 1));
    rows.set("junk", new Uint8Array([1, 2, 3]));
    const { answers } = carrier(kept);
    await settle();
    expect(answers.carried(ADA.peerId)).toEqual([]);
    expect(answers.carried(SELF.peerId)).toEqual([]);
  });
});
