import { PEER_A } from "@syncmesh/kernel/test-fixtures";
import { NEEDS, isWorthDialling, readNeed } from "@syncmesh/transport";
import { expect, test } from "bun:test";

import { advertisement, hintFrom, hintNames, needIn, withNeed } from "../advert.js";

test("a device looks for one link fewer than it may have", () => {
  expect([0, 2, 3, 4, 5].map((links) => readNeed(links, 4))).toEqual([
    "wants",
    "wants",
    "room",
    "full",
    "full",
  ] as const);
  // a radio that carries one link looks for that one
  expect([0, 1].map((links) => readNeed(links, 1))).toEqual(["wants", "full"]);
});

test("only one that looks for links dials, and one that is full is asked only by who has none", () => {
  expect(isWorthDialling(3, 4, "wants")).toBe(false);
  expect(isWorthDialling(2, 4, "room")).toBe(true);
  expect(isWorthDialling(2, 4, "full")).toBe(false);
  expect(isWorthDialling(0, 4, "full")).toBe(true);
});

test("how a device stands is in its name, and does not hide whose it is", () => {
  for (const need of NEEDS) {
    const salt = withNeed(Uint8Array.of(0xff, 7), need);
    const advert = advertisement(PEER_A, "service", { salt });
    for (const heard of [{ localName: advert.localName }, advert]) {
      const hint = hintFrom(heard, "service") ?? "";
      expect(needIn(hint)).toBe(need);
      expect(hintNames(hint, PEER_A)).toBe(true);
    }
  }
});
