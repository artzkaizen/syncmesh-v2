import { decodeRelayFrame } from "@syncmesh/relay";
import { decodeFrame } from "@syncmesh/transport";
import {
  bytesToHex,
  decodeAndVerify,
  decodeCbor,
  decodeEventCore,
  encodeEventCore,
  hexToBytes,
  verifyAnswer,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import raw from "../../answer-vectors.json" with { type: "json" };
import relay from "../../relay-vectors.json" with { type: "json" };
import { answerVectors, sessionAnswerWire } from "../generate-answer-vectors.js";

describe("answer and blank vectors — frozen (plan/api-redesign.md, 15.0 part 3, 15.1 part 4)", () => {
  test("the generator still produces the frozen file byte-for-byte (change the wire, change the vectors — deliberately)", () => {
    expect(JSON.parse(JSON.stringify(answerVectors()))).toEqual(raw);
  });

  for (const v of raw.answers) {
    test(v.description, () => {
      const answer = verifyAnswer(hexToBytes(v.wireHex).unwrap()).unwrap();
      expect<string>(answer.signer).toBe(raw.holderId);
      expect<string>(answer.author).toBe(raw.authorId);
      expect([Number(answer.seq), Number(answer.through)]).toEqual([v.seq, v.through]);
      expect<string>(answer.verdict).toBe(v.verdict);
      expect(answer.tag ?? null).toBe(v.tag);
    });
  }

  for (const v of raw.blanks) {
    test(v.description, () => {
      const wire = hexToBytes(v.wireHex).unwrap();
      const { event, core } = decodeAndVerify(wire).unwrap();
      const refused = decodeAndVerify(hexToBytes(raw.refusedWireHex).unwrap()).unwrap().event;
      // it stands where the refused write would: the same id, stamp and partition, no changes
      expect<string>(event.id).toBe(v.eventId);
      expect(event.id).toBe(refused.id);
      expect(event.hlc[0].epochMilliseconds).toBe(refused.hlc[0].epochMilliseconds);
      expect(event.partition).toBe(refused.partition);
      expect(event.changes).toEqual([]);
      expect<string | undefined>(event.blank?.signer).toBe(raw.holderId);
      expect<string | undefined>(event.blank?.reason).toBe(v.reason);
      expect(event.blank?.tag).toBe(v.tag);
      expect(event.blank?.touched.map(([table, key]) => [`${table}`, `${key}`])).toEqual(v.touched);
      // and re-encodes byte for byte, so whoever holds it hands on what the key holder signed
      expect(bytesToHex(encodeEventCore(decodeEventCore(core).unwrap()))).toBe(bytesToHex(core));
      const outer = decodeCbor(wire).unwrap();
      expect(Array.isArray(outer) && outer.length).toBe(2);
    });
  }

  test("an answer is carried between two devices under session tag 11, and across a relay under 24", () => {
    const session = decodeFrame(sessionAnswerWire()).unwrap();
    expect(session.kind).toBe("answer");
    const framed = relay.vectors.find((v) => v.kind === "answer");
    const across = decodeRelayFrame(hexToBytes(framed?.wireHex ?? "").unwrap()).unwrap();
    expect(across.kind).toBe("answer");
    if (session.kind !== "answer" || across.kind !== "answer") throw new Error("fixture");
    expect(bytesToHex(across.wire)).toBe(bytesToHex(session.wire));
    expect(verifyAnswer(across.wire).unwrap().verdict).toBe("accepted");
  });

  test("a hello says whether the room's holder answers, and a version refusal names what it speaks", () => {
    const hellos = relay.vectors
      .filter((v) => v.kind === "hello")
      .map((v) => decodeRelayFrame(hexToBytes(v.wireHex).unwrap()).unwrap());
    const said = hellos.flatMap((h) => (h.kind === "hello" ? [[h.durable, h.answers]] : []));
    expect(said.filter(([, answers]) => answers)).toEqual([
      [true, true],
      [false, true],
    ]);
    const refusal = relay.vectors.filter((v) => v.kind === "error").at(-1);
    const decoded = decodeRelayFrame(hexToBytes(refusal?.wireHex ?? "").unwrap()).unwrap();
    expect(decoded.kind === "error" && decoded.versions).toEqual([5]);
  });
});
