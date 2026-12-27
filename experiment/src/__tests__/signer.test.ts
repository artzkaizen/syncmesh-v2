import { createIdentity, verify } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { usePlatformSigner } from "../signer.js";

test("the platform signs as the library does, and refuses what it refuses", () => {
  const identity = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
  const message = new TextEncoder().encode("a task at the gate");
  const before = identity.sign(message);
  usePlatformSigner();
  expect(identity.sign(message)).toEqual(before);
  expect(verify(message, before, identity.publicKey)).toBe(true);
  expect(verify(Uint8Array.of(...message, 1), before, identity.publicKey)).toBe(false);
  expect(verify(message, new Uint8Array(3), identity.publicKey)).toBe(false);
});
