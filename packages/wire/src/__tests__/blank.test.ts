import { parseSeqNum, eventId, type PartitionKey } from "@syncmesh/kernel";
import { describe, expect, test } from "bun:test";

import { blankRulesOut, contentHash, issueBlank, touchedRows } from "../blank.js";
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
      hash: contentHash(encodeEventCore(WRITE)),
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

  test("a blank that carries changes, or is not the shape of one, is malformed", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "refused", tag: "PolicyDenied" });
    const core = decodeCbor(blank.core).unwrap();
    if (!(core instanceof Map)) throw new Error("fixture: not a map");
    const withChanges = decodeCbor(signEvent(WRITE, IDENTITY_B).core).unwrap();
    if (!(withChanges instanceof Map)) throw new Error("fixture: not a map");
    const carrying = new Map(core).set(7, withChanges.get(7) ?? []);
    expect(decodeEventCore(encodeCbor(carrying)).isErr()).toBe(true);
    expect(decodeEventCore(encodeCbor(new Map(core).set(12, "blank"))).isErr()).toBe(true);
    const held = core.get(12);
    if (!Array.isArray(held)) throw new Error("fixture: no blank");
    // no content hash: nothing says which write it stands for
    expect(decodeEventCore(encodeCbor(new Map(core).set(12, held.slice(0, 4)))).isErr()).toBe(true);
    const short = [...held.slice(0, 4), new Uint8Array(8)];
    expect(decodeEventCore(encodeCbor(new Map(core).set(12, short))).isErr()).toBe(true);
  });

  /** The blank's core with its reason replaced, as a later build's key holder would sign it. */
  const withReason = (reason: string) => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "refused", tag: "PolicyDenied" });
    const core = decodeCbor(blank.core).unwrap();
    if (!(core instanceof Map)) throw new Error("fixture: not a map");
    const held = core.get(12);
    if (!Array.isArray(held)) throw new Error("fixture: no blank");
    const bytes = encodeCbor(new Map(core).set(12, [held[0] ?? null, reason, ...held.slice(2)]));
    return { core: bytes, wire: encodeCbor([bytes, IDENTITY_A.sign(bytes)]) };
  };

  test("a reason this build has no name for is still a blank, and reads as unknown (15.0 part 1)", () => {
    const later = withReason("vetoed");
    const { event } = decodeAndVerify(later.wire).unwrap();
    expect(event.blank?.reason).toBe("unknown");
    expect(event.blank?.named).toBe("vetoed");
    expect(event.blank?.touched).toHaveLength(2);
    expect(event.changes).toEqual([]);
    // and goes back out as the key holder signed it, reason and all
    expect(encodeEventCore(event)).toEqual(later.core);
  });

  test("a known reason carries no second name, and a reason that is not text is malformed", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "erased", tag: "erased" });
    expect(decodeEventCore(blank.core).unwrap().blank?.named).toBeUndefined();
    const core = decodeCbor(blank.core).unwrap();
    if (!(core instanceof Map)) throw new Error("fixture: not a map");
    const held = core.get(12);
    if (!Array.isArray(held)) throw new Error("fixture: no blank");
    const numbered = new Map(core).set(12, [held[0] ?? null, 7, ...held.slice(2)]);
    expect(decodeEventCore(encodeCbor(numbered)).isErr()).toBe(true);
  });

  test("elements a later build adds after the hash are set aside, not refused", () => {
    const blank = issueBlank(IDENTITY_A, WRITE, { reason: "refused", tag: "PolicyDenied" });
    const core = decodeCbor(blank.core).unwrap();
    if (!(core instanceof Map)) throw new Error("fixture: not a map");
    const held = core.get(12);
    if (!Array.isArray(held)) throw new Error("fixture: no blank");
    const longer = new Map(core).set(12, [...held, "something new"]);
    expect(decodeEventCore(encodeCbor(longer)).unwrap().blank?.reason).toBe("refused");
  });
});

describe("a blank stands for one write's content, not for whatever holds its number", () => {
  const blankOf = (event: typeof WRITE, core?: Uint8Array) =>
    decodeEventCore(
      issueBlank(IDENTITY_A, event, { reason: "refused", tag: "x" }, core).core,
    ).unwrap().blank ??
    (() => {
      throw new Error("fixture: no blank");
    })();

  test("it stands for the write it was made from, held as the event or as its signed core", () => {
    const blank = blankOf(WRITE);
    expect(blankRulesOut(blank, { event: WRITE })).toBe(true);
    expect(blankRulesOut(blank, signEvent(WRITE, IDENTITY_B))).toBe(true);
  });

  test("it does not stand for another write under the same number", () => {
    const blank = blankOf(WRITE);
    const other = { ...WRITE, changes: [WRITE.changes[1]] } as const;
    expect(blankRulesOut(blank, { event: other })).toBe(false);
    // the same rows at another time are another write too
    const later = { ...WRITE, hlc: hlcAt(1_700_000_000_001) } as const;
    expect(blankRulesOut(blank, { event: later })).toBe(false);
  });

  test("a sealed write is bound by everything but its sealed payload, which no two sends share", () => {
    const sealing = (salt: number) => ({
      seal: (_partition: PartitionKey, plain: Uint8Array) => Uint8Array.from([salt, ...plain]),
    });
    const sent = signEvent(WRITE, IDENTITY_B, sealing(1));
    const blank = blankOf(WRITE, sent.core);
    // the author holds its write in the clear, a carrier holds the sealed core it was sent
    expect(blankRulesOut(blank, { event: WRITE })).toBe(true);
    expect(blankRulesOut(blank, sent)).toBe(true);
    // sealed again under another nonce, it is the same write
    expect(blankRulesOut(blank, signEvent(WRITE, IDENTITY_B, sealing(2)))).toBe(true);
    const later = { ...WRITE, hlc: hlcAt(1_700_000_000_001) } as const;
    expect(blankRulesOut(blank, signEvent(later, IDENTITY_B, sealing(1)))).toBe(false);
    // and a blank made from the clear write is not matched by its header alone
    const clear = blankOf(WRITE);
    const emptied = { ...WRITE, changes: [] } as const;
    expect(blankRulesOut(clear, { event: emptied })).toBe(false);
  });
});
