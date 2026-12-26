import { chacha20poly1305, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 as bundled } from "@noble/hashes/sha2.js";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { sha256, supplyBulkCrypto, xchacha, type BulkCrypto } from "../bulk.js";

const counted = { hashes: 0, seals: 0 };
/** A host's own, built on the one here that takes the short nonce. */
const host: BulkCrypto = {
  sha256: () => {
    counted.hashes += 1;
    const hash = createHash("sha256");
    return {
      digest: () => new Uint8Array(hash.digest()),
      update: (bytes) => void hash.update(bytes),
    };
  },
  open: (key, nonce, sealed, beside) => chacha20poly1305(key, nonce, beside).decrypt(sealed),
  seal: (key, nonce, text, beside) => {
    counted.seals += 1;
    return chacha20poly1305(key, nonce, beside).encrypt(text);
  },
};

const text = (length: number) => Uint8Array.from({ length }, (_, at) => (at * 7) % 256);
const [key, nonce, beside] = [text(32), text(24), text(9)];

describe("hashing and sealing by the host", () => {
  test("one whose answers differ is not taken", () => {
    const wrong = { ...host, seal: (_k: Uint8Array, _n: Uint8Array, given: Uint8Array) => given };
    expect(supplyBulkCrypto(wrong)).toBe(false);
    // and least of all one that opens what somebody changed
    const trusting = { ...host };
    trusting.open = (its, short, sealed, given) => {
      const body = sealed.slice(0, -16);
      return chacha20poly1305(its, short, given).encrypt(body).slice(0, -16);
    };
    expect(supplyBulkCrypto(trusting)).toBe(false);
    counted.hashes = 0;
    sha256(text(10_000));
    expect(counted.hashes).toBe(0);
  });

  test("what is large goes to it, and the bytes are the same", () => {
    expect(supplyBulkCrypto(host)).toBe(true);
    counted.seals = 0;
    for (const length of [0, 100, 2047, 2048, 262_144]) {
      const given = text(length);
      const sealed = xchacha(key, nonce, beside).encrypt(given);
      expect(sealed).toEqual(xchacha20poly1305(key, nonce, beside).encrypt(given));
      expect(xchacha(key, nonce, beside).decrypt(sealed)).toEqual(given);
      expect(sha256(given)).toEqual(bundled(given));
    }
    expect(counted.seals).toBe(2);
  });

  test("a hash that is fed in parts, at any place of a larger buffer", () => {
    const hash = sha256.create();
    const whole = text(9000);
    for (const [from, to] of [
      [0, 1],
      [1, 4097],
      [4097, 9000],
    ] as const)
      hash.update(whole.subarray(from, to));
    expect(hash.digest()).toEqual(bundled(whole));
    const at = new Uint8Array(9001);
    at.set(whole, 1);
    const sealed = xchacha(key, nonce).encrypt(at.subarray(1));
    expect(sealed).toEqual(xchacha20poly1305(key, nonce).encrypt(whole));
  });

  test("what was changed on the way does not open", () => {
    const sealed = xchacha(key, nonce).encrypt(text(5000));
    sealed[2500] = (sealed[2500] ?? 0) ^ 1;
    expect(() => xchacha(key, nonce).decrypt(sealed)).toThrow();
  });
});
