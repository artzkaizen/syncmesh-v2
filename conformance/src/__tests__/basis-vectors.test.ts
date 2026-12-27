import {
  bytesToHex,
  decodeAndVerify,
  encodeCbor,
  encodeEventCore,
  hexToBytes,
  sameContent,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import raw from "../../basis-vectors.json" with { type: "json" };
import { basisVectors } from "../generate-basis-vectors.js";

describe("basis vectors — frozen (D53)", () => {
  test("the generator still produces the frozen file byte-for-byte", () => {
    expect(JSON.parse(JSON.stringify(basisVectors()))).toEqual(raw);
  });

  for (const v of raw.events) {
    test(`event: ${v.description}`, () => {
      const core = hexToBytes(v.coreHex).unwrap();
      const wire = encodeCbor([core, hexToBytes(v.sigHex).unwrap()]);
      const { event } = decodeAndVerify(wire).unwrap();
      expect(String(event.peerId)).toBe(raw.authorId);
      const read = (event.basis ?? []).map(({ peerId, seqNum, hash }) => ({
        peerId: String(peerId),
        seq: Number(seqNum),
        hashHex: hash === undefined ? null : bytesToHex(hash),
      }));
      expect(read).toEqual(v.basis);
      expect(event.changes).toHaveLength(1);
      expect(bytesToHex(encodeEventCore(event)) === v.coreHex).toBe(v.reencodes);
    });
  }

  for (const group of raw.matches)
    for (const v of group.held)
      test(`${group.description}: ${v.description}`, () => {
        const held = decodeAndVerify(hexToBytes(v.heldWireHex).unwrap()).unwrap();
        expect(sameContent(hexToBytes(group.hashHex).unwrap(), held)).toBe(v.matches);
      });
});
