import { supplySigner } from "@syncmesh/wire";
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

/** What stands before the 32 bytes of an Ed25519 key in the two formats (RFC 8410). */
const PRIVATE = Buffer.from("302e020100300506032b657004220420", "hex");
const PUBLIC = Buffer.from("302a300506032b6570032100", "hex");

/** Each key is read once: a crowd is checked again and again under the same few. */
const createKeys = (read: (key: Uint8Array) => KeyObject) => {
  const keys = new Map<string, KeyObject>();
  return (key: Uint8Array): KeyObject => {
    const name = Buffer.from(key).toString("hex");
    const held = keys.get(name) ?? read(key);
    keys.set(name, held);
    return held;
  };
};

/**
 * Signs and checks with what the platform has, as an app on a phone does. In JavaScript the
 * signatures of thirty phones would fill the one processor core that a run has.
 */
export const usePlatformSigner = (): void => {
  const secret = createKeys((seed) =>
    createPrivateKey({ format: "der", key: Buffer.concat([PRIVATE, seed]), type: "pkcs8" }),
  );
  const open = createKeys((key) =>
    createPublicKey({ format: "der", key: Buffer.concat([PUBLIC, key]), type: "spki" }),
  );
  supplySigner({
    sign: (message, seed) => new Uint8Array(sign(null, message, secret(seed))),
    verify: (message, signature, key) => verify(null, message, open(key), signature),
  });
};
