import { parseSeqNum } from "@syncmesh/kernel";
import { isPanic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import { issueAnswer, verifyAnswer } from "../answer.js";
import { decodeCbor } from "../cbor-decode.js";
import { encodeCbor } from "../cbor.js";
import { IDENTITY_A, IDENTITY_B } from "./fixtures.js";

const NOW = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const seq = (n: number) => parseSeqNum(n).unwrap();
const REQUEST = { author: IDENTITY_B.peerId, seq: seq(3), verdict: "accepted", now: NOW } as const;

const refusedAs = (wire: Uint8Array) => {
  const verified = verifyAnswer(wire);
  return verified.isErr() && verified.error._tag;
};

/** The `[core, sig]` halves of a wire answer. */
const halves = (wire: Uint8Array) => {
  const outer = decodeCbor(wire).unwrap();
  if (
    !Array.isArray(outer) ||
    !(outer[0] instanceof Uint8Array) ||
    !(outer[1] instanceof Uint8Array)
  )
    throw new Error("fixture: not an envelope");
  return { core: outer[0], sig: outer[1] };
};

describe("the key holder's signed answer to a write (15.1 part 4)", () => {
  test("round-trips: one event, and the signer is the signing identity", () => {
    const answer = verifyAnswer(issueAnswer(IDENTITY_A, REQUEST)).unwrap();
    expect(answer).toMatchObject({
      v: 1,
      signer: IDENTITY_A.peerId,
      author: IDENTITY_B.peerId,
      seq: seq(3),
      through: seq(3),
      verdict: "accepted",
    });
    expect(answer.tag).toBeUndefined();
    expect(answer.issuedAt.epochMilliseconds).toBe(NOW.epochMilliseconds);
  });

  test("a run, a refusal with its tag, a wait with what it waits for, and `later`", () => {
    const run = verifyAnswer(issueAnswer(IDENTITY_A, { ...REQUEST, through: seq(9) })).unwrap();
    expect([run.seq, run.through]).toEqual([seq(3), seq(9)]);
    const refused = issueAnswer(IDENTITY_A, { ...REQUEST, verdict: "refused", tag: "NotAllowed" });
    expect(verifyAnswer(refused).unwrap()).toMatchObject({ verdict: "refused", tag: "NotAllowed" });
    const waiting = issueAnswer(IDENTITY_A, {
      ...REQUEST,
      verdict: "waiting",
      tag: "row-not-arrived",
    });
    expect(verifyAnswer(waiting).unwrap().tag).toBe("row-not-arrived");
    expect(
      verifyAnswer(issueAnswer(IDENTITY_A, { ...REQUEST, verdict: "later" })).unwrap(),
    ).toMatchObject({
      verdict: "later",
    });
  });

  test("a core signed by somebody else than it names is refused", () => {
    const { core } = halves(issueAnswer(IDENTITY_A, REQUEST));
    expect(refusedAs(encodeCbor([core, IDENTITY_B.sign(core)]))).toBe("BadReceiptSignature");
  });

  test("a core altered after signing is refused", () => {
    const { sig } = halves(issueAnswer(IDENTITY_A, REQUEST));
    const other = halves(issueAnswer(IDENTITY_A, { ...REQUEST, seq: seq(4) })).core;
    expect(refusedAs(encodeCbor([other, sig]))).toBe("BadReceiptSignature");
  });

  test("an unknown verdict, a sentence for a tag and a run that goes backwards are malformed", () => {
    const signed = (entries: readonly (readonly [number, string | number])[]) => {
      const { core } = halves(issueAnswer(IDENTITY_A, REQUEST));
      const map = decodeCbor(core).unwrap();
      if (!(map instanceof Map)) throw new Error("fixture: not a map");
      for (const [key, value] of entries) map.set(key, value);
      const bytes = encodeCbor(map);
      return encodeCbor([bytes, IDENTITY_A.sign(bytes)]);
    };
    expect(refusedAs(signed([[5, "maybe"]]))).toBe("MalformedReceipt");
    expect(refusedAs(signed([[6, "a rule said no"]]))).toBe("MalformedReceipt");
    expect(refusedAs(signed([[4, 2]]))).toBe("MalformedReceipt");
    expect(refusedAs(signed([[0, 2]]))).toBe("MalformedReceipt");
    expect(refusedAs(new Uint8Array([1, 2, 3]))).toBeTruthy();
  });

  test("issuing with a sentence for a tag, or a run that goes backwards, is a definition mistake", () => {
    const sentence = () => issueAnswer(IDENTITY_A, { ...REQUEST, tag: "it was refused" });
    const backwards = () => issueAnswer(IDENTITY_A, { ...REQUEST, through: seq(1) });
    for (const mistake of [sentence, backwards]) {
      let thrown: unknown;
      try {
        mistake();
      } catch (cause) {
        thrown = cause;
      }
      expect(isPanic(thrown)).toBe(true);
    }
  });
});
