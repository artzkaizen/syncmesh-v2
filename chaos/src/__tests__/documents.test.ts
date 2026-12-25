import { createIdentity } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { blockedWord } from "../documents.js";

test("only a retained edit waiting for a specifically refused dependency is accounted for", () => {
  const author = createIdentity(new Uint8Array(32)).unwrap().peerId;
  const words = new Map([
    ["first", { author, seqNum: 1, eventId: "a-1", dependencies: [] }],
    ["later", { author, seqNum: 2, eventId: "a-2", dependencies: ["first"] }],
  ]);
  const held = new Set<string>();
  const pending = new Set(["later"]);
  const denied = new Set(["a-1"]);
  expect(blockedWord("later", words, { held, pending }, denied)).toBe(true);
  expect(blockedWord("later", words, { held, pending }, new Set(["b-1"]))).toBe(false);
  expect(blockedWord("later", words, { held, pending: new Set() }, denied)).toBe(false);
  held.add("first");
  expect(blockedWord("later", words, { held, pending }, denied)).toBe(false);
});
