import { PEER_A, PEER_B } from "@syncmesh/kernel/test-fixtures";
import { describe, expect, test } from "bun:test";

import {
  GROUP_TAG_BYTES,
  HINT_CHARS,
  advertisement,
  groupTag,
  hintFrom,
  hintNames,
  inFleet,
  newSalt,
  peerHint,
} from "../advert.js";
import { shouldDial } from "../dial.js";

const SERVICE = "19d74c40-95d0-4b3c-a4a3-d4a8c8bdfe01";

describe("what a device says before anyone has connected", () => {
  test("the whole advertisement stays inside what a BLE payload can hold", () => {
    const advert = advertisement(PEER_A, SERVICE);
    // 31 bytes total: three for flags, eighteen for a 128-bit service UUID, and a name costs its
    // own two-byte header — so the name has to be short, which is the reason for a hint at all
    expect(advert.localName).toHaveLength(8);
    expect(3 + 18 + 2 + advert.localName.length).toBeLessThanOrEqual(31);
  });

  test("the same hint travels in both fields, because the platforms disagree about which survives", () => {
    const advert = advertisement(PEER_A, SERVICE);
    expect(hintFrom({ localName: advert.localName }, SERVICE)).toBe(peerHint(PEER_A));
    expect(hintFrom({ serviceDataBase64: advert.serviceDataBase64 }, SERVICE)).toBe(
      peerHint(PEER_A),
    );
  });

  test("someone else's advertisement reads as nothing rather than as a peer", () => {
    expect(hintFrom({ localName: "Jeff's Headphones" }, SERVICE)).toBeUndefined();
    expect(hintFrom({}, SERVICE)).toBeUndefined();
    expect(hintFrom({ localName: "zz zz zz" }, SERVICE)).toBeUndefined(); // right length, not ours
    expect(hintFrom({ serviceDataBase64: { [SERVICE]: "not base64!" } }, SERVICE)).toBeUndefined();
  });

  test("different peers get different hints, and the dial rule holds on them", () => {
    const a = peerHint(PEER_A);
    const b = peerHint(PEER_B);
    expect(a).not.toBe(b);
    expect(shouldDial(a, b)).not.toBe(shouldDial(b, a));
  });

  test("a hint names one peer, and is another one under another salt", () => {
    const [one, two] = [newSalt(), Uint8Array.of(1, 2)].map((salt) => peerHint(PEER_A, salt));
    expect(one).not.toBe(two);
    expect(one).toHaveLength(HINT_CHARS);
    // whoever knows the peer knows it under both; nobody else can tell that they are one
    for (const hint of [one ?? "", two ?? ""]) {
      expect(hintNames(hint, PEER_A)).toBe(true);
      expect(hintNames(hint, PEER_B)).toBe(false);
      expect(String(PEER_A)).not.toContain(hint.slice(4));
    }
  });
});

describe("the group, in the bytes the scan response has to spare", () => {
  const salt = Uint8Array.of(7, 9);
  const ward = advertisement(PEER_A, SERVICE, { group: "ward-3", salt });

  test("fits beside the service, and leaves the hint whole", () => {
    // two bytes for the header of the field and sixteen for the service it belongs to
    expect(18 + atob(ward.serviceDataBase64[SERVICE] ?? "").length).toBeLessThanOrEqual(31);
    expect(hintFrom(ward, SERVICE)).toBe(peerHint(PEER_A, salt));
  });

  test("two fleets tag differently, and one fleet differently under another salt", () => {
    expect(groupTag("ward-3", salt)).not.toEqual(groupTag("depot", salt));
    expect(groupTag("ward-3", salt)).not.toEqual(groupTag("ward-3", Uint8Array.of(7, 8)));
    expect(groupTag("ward-3", salt)).toHaveLength(GROUP_TAG_BYTES);
  });

  test("a scanner knows its own fleet by it, and refuses another", () => {
    expect(inFleet(ward, "ward-3", SERVICE)).toBe(true);
    expect(inFleet(ward, "depot", SERVICE)).toBe(false);
  });

  test("an advertisement that says no group is refused by nobody", () => {
    expect(inFleet(advertisement(PEER_A, SERVICE), "ward-3", SERVICE)).toBe(true);
    expect(inFleet({ serviceDataBase64: undefined }, "ward-3", SERVICE)).toBe(true);
  });
});
