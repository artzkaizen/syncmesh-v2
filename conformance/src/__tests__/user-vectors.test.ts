import { bytesToHex, decodeEventCore, encodeEventCore, hexToBytes } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import raw from "../../user-vectors.json" with { type: "json" };
import { userVectors } from "../generate-user-vectors.js";

const read = (hex: string) => decodeEventCore(hexToBytes(hex).unwrap());

describe("user vectors — frozen (E2)", () => {
  test("the generator still produces the frozen file byte-for-byte (change the wire, change the vectors — deliberately)", () => {
    expect(JSON.parse(JSON.stringify(userVectors()))).toEqual(raw);
  });

  test("an event that names nobody says nothing", () => {
    expect(read(raw.absent).unwrap().user).toBeUndefined();
  });

  for (const { description, coreHex, user } of raw.users)
    test(`${description}: read whole, and written back the same`, () => {
      const event = read(coreHex).unwrap();
      expect({ ...event.user, role: event.user?.role ?? null }).toEqual(user);
      expect(bytesToHex(encodeEventCore(event))).toBe(coreHex);
    });

  for (const { description, coreHex } of raw.refused)
    test(`${description} refuses the event`, () => {
      expect(read(coreHex).isErr()).toBe(true);
    });
});
