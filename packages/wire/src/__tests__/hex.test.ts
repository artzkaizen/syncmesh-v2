import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { bytesEqual, bytesToHex, hexToBytes } from "../hex.js";

describe("hex", () => {
  test("round-trips and rejects bad input as a value", () => {
    expect(bytesToHex(hexToBytes("00ff10").unwrap())).toBe("00ff10");
    expect(hexToBytes("").unwrap()).toHaveLength(0);
    for (const bad of ["0", "0G", "FF", "zz"]) expect(hexToBytes(bad).isErr()).toBe(true);
  });

  test("a refusal says how long the input was and nothing of what it held", () => {
    // what is parsed may be a key: a seed read back from a database, a secret from the environment
    const nearlyKey = `${"a1".repeat(31)}zz`;
    const refused = hexToBytes(nearlyKey);
    expect(refused.isErr() && refused.error.length).toBe(64);
    expect(JSON.stringify(refused.isErr() && Object.entries(refused.error))).not.toContain("a1a1");
    expect(refused.isErr() && refused.error.message).not.toContain("a1a1");
  });

  test("property: bytes → hex → bytes is identity", () => {
    fc.assert(
      fc.property(fc.uint8Array(), (bytes) => {
        expect(bytesEqual(hexToBytes(bytesToHex(bytes)).unwrap(), bytes)).toBe(true);
      }),
    );
  });
});
