import { parseSeqNum, eventId } from "@syncmesh/kernel";
import { describe, expect, test } from "bun:test";

import { issueBlank, touchedRows } from "../blank.js";
import { decodeCbor } from "../cbor-decode.js";
import { encodeCbor } from "../cbor.js";
import { decodeAndVerify, signEvent } from "../envelope.js";
import { decodeEventCore, encodeEventCore } from "../event-codec.js";
import {
  IDENTITY_A,
  IDENTITY_B,
  hlcAt,
  key,
  partition,
  procedure,
  row,
  table,
} from "./fixtures.js";

const seq = parseSeqNum(4).unwrap();

/** A write by B: two rows of one table, in one partition. */
const WRITE = {
  v: 1,
  id: eventId(IDENTITY_B.peerId, seq),
  peerId: IDENTITY_B.peerId,
  seqNum: seq,
  hlc: hlcAt(1_700_000_000_000),
  procedure: procedure("notes.add"),
  partition: partition("org:acme"),
  changes: [
    { kind: "insert", table: table("notes"), key: key("n1"), row: row({ id: "n1", body: "x" }) },
    { kind: "update", table: table("notes"), key: key("n2"), patch: row({ body: "y" }) },
    { kind: "delete", table: table("notes"), key: key("n1") },
  ],
} as const;

describe("a blank: an event id nobody will hold, under the key holder's signature (15.0 part 3)", () => {
  test("stands at the event's id with its stamp and partition, and none of its changes", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "refused", tag: "PolicyDenied" });
    const { event } = decodeAndVerify(blank.wire).unwrap();
    expect(event.id).toBe(WRITE.id);
    expect(event.peerId).toBe(IDENTITY_B.peerId);
    expect(event.hlc[0].epochMilliseconds).toBe(WRITE.hlc[0].epochMilliseconds);
    expect(event.partition).toBe(WRITE.partition);
    expect(event.changes).toEqual([]);
    expect(event.blank).toEqual({
      signer: IDENTITY_A.peerId,
      reason: "refused",
      tag: "PolicyDenied",
      touched: [
        [table("notes"), key("n1")],
        [table("notes"), key("n2")],
      ],
    });
  });

  test("names each row the event wrote once", () => {
    expect(touchedRows(WRITE)).toHaveLength(2);
  });

  test("re-encodes byte for byte, so whoever holds it hands on what the key holder signed", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "erased", tag: "erased" });
    expect(encodeEventCore(decodeEventCore(blank.core).unwrap())).toEqual(blank.core);
  });

  test("verifies under its signer, never under the author it names", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "refused", tag: "PolicyDenied" });
    // the author signing the same core is not the signer the core names
    const forged = encodeCbor([blank.core, IDENTITY_B.sign(blank.core)]);
    const refused = decodeAndVerify(forged);
    expect(refused.isErr() && refused.error._tag).toBe("BadSignature");
  });

  test("an author cannot blank by naming itself and signing: the signer is in the signed core", () => {
    const own = issueBlank(IDENTITY_B, WRITE, { reason: "refused", tag: "PolicyDenied" });
    // it verifies, as B's; a receiver refuses it because B is not the key holder
    expect(decodeAndVerify(own.wire).unwrap().event.blank?.signer).toBe(IDENTITY_B.peerId);
  });

  test("a blank that carries changes, or an unknown reason, is malformed", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "refused", tag: "PolicyDenied" });
    const core = decodeCbor(blank.core).unwrap();
    if (!(core instanceof Map)) throw new Error("fixture: not a map");
    const withChanges = decodeCbor(signEvent(WRITE, IDENTITY_B).core).unwrap();
    if (!(withChanges instanceof Map)) throw new Error("fixture: not a map");
    const carrying = new Map(core).set(7, withChanges.get(7) ?? []);
    expect(decodeEventCore(encodeCbor(carrying)).isErr()).toBe(true);
    const held = core.get(12);
    if (!Array.isArray(held)) throw new Error("fixture: no blank");
    const odd = new Map(core).set(12, [
      held[0] ?? null,
      "vetoed",
      held[2] ?? null,
      held[3] ?? null,
    ]);
    expect(decodeEventCore(encodeCbor(odd)).isErr()).toBe(true);
    expect(decodeEventCore(encodeCbor(new Map(core).set(12, "blank"))).isErr()).toBe(true);
  });
});
