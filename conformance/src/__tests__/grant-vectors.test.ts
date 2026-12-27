import { parsePeerId } from "@syncmesh/kernel";
import {
  bytesToHex,
  decodeCbor,
  decodeGrantRecord,
  encodeGrantRecord,
  hexToBytes,
  parseGrant,
  splitGrant,
} from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import raw from "../../grant-vectors.json" with { type: "json" };
import { grantVectors } from "../generate-grant-vectors.js";

const issuer = parsePeerId(raw.issuerId).unwrap();
const bytes = (hex: string) => hexToBytes(hex).unwrap();

describe("grant vectors — frozen", () => {
  test("the generator still produces the frozen file byte-for-byte (change the wire, change the vectors — deliberately)", () => {
    expect(JSON.parse(JSON.stringify(grantVectors()))).toEqual(raw);
  });

  for (const v of raw.vectors)
    test(v.description, () => {
      const wire = bytes(v.wireHex);
      expect(String(parseGrant(wire, issuer).unwrap().device)).toBe(raw.deviceId);
      for (const { core } of splitGrant(wire).unwrap()) {
        const record = decodeCbor(core).andThen(decodeGrantRecord).unwrap();
        expect(bytesToHex(encodeGrantRecord(record))).toBe(bytesToHex(core));
      }
    });

  test("no reader's part names a partition the reader is not in", () => {
    for (const { partitions, wireHex } of raw.slices.readers) {
      const text = new TextDecoder().decode(bytes(wireHex ?? ""));
      for (const named of ["organization:acme", "organization:globex"])
        if (!partitions.includes(named)) expect(text).not.toContain(named);
    }
  });
});
