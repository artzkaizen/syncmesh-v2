import { hchacha, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { swap32IfBE, u32, u8 } from "@noble/ciphers/utils.js";
import { sha256 as bundled } from "@noble/hashes/sha2.js";
import { Result } from "@syncmesh/result";

import { bytesEqual } from "./hex.js";

/**
 * Hashing and sealing as the platform can do it. The bundled ones are JavaScript: fast enough for
 * a message anywhere, and slow for a file on a phone, whose engine compiles nothing as it runs.
 */

/** A hash that is fed as the bytes come. */
export interface Hasher {
  readonly update: (bytes: Uint8Array) => void;
  readonly digest: () => Uint8Array;
}

/** What a host may supply in place of the bundled implementations. Each call is synchronous. */
export interface BulkCrypto {
  readonly sha256: () => Hasher;
  /** ChaCha20-Poly1305 with a nonce of 12 bytes; the tag of 16 follows the text. */
  readonly seal: (
    key: Uint8Array,
    nonce: Uint8Array,
    text: Uint8Array,
    beside: Uint8Array | undefined,
  ) => Uint8Array;
  /** The text again. Throws where it does not open. */
  readonly open: (
    key: Uint8Array,
    nonce: Uint8Array,
    sealed: Uint8Array,
    beside: Uint8Array | undefined,
  ) => Uint8Array;
}

/** Below this the way to the host and back costs more than it saves. */
const WORTH_BYTES = 2048;

let supplied: BulkCrypto | undefined;

/** Whether a host's answers are the bundled one's. One that differs would lose files in silence. */
const agrees = (host: BulkCrypto): boolean => {
  const text = Uint8Array.from({ length: 5000 }, (_, at) => at % 251);
  const [key, nonce, beside] = [text.slice(0, 32), text.slice(7, 31), text.slice(40, 57)];
  const hash = host.sha256();
  hash.update(text.subarray(0, 1000));
  hash.update(text.subarray(1000));
  const sealed = xchacha20poly1305(key, nonce, beside).encrypt(text);
  const own = overHost(host, key, nonce, beside);
  const changed = sealed.slice();
  changed[2500] = (changed[2500] ?? 0) ^ 1;
  return (
    Result.try(() => own.decrypt(changed)).isErr() &&
    bytesEqual(hash.digest(), bundled(text)) &&
    bytesEqual(own.encrypt(text), sealed) &&
    bytesEqual(own.decrypt(sealed), text)
  );
};

/**
 * Takes the host's own implementation for what is large, process-wide, as `supplySigner` does.
 *
 * It replaces an implementation, never a decision: what a file is called and how it is sealed are
 * the same bytes either way, and one whose answers differ is not taken.
 *
 * @returns Whether it was taken.
 */
export const supplyBulkCrypto = (host: BulkCrypto): boolean => {
  if (!agrees(host)) return false;
  supplied = host;
  return true;
};

/** The hash of `bytes`. `create` makes one that is fed as they come. */
export const sha256 = Object.assign(
  (bytes: Uint8Array): Uint8Array => {
    if (supplied === undefined || bytes.length < WORTH_BYTES) return bundled(bytes);
    const hash = supplied.sha256();
    hash.update(bytes);
    return hash.digest();
  },
  {
    create: (): Hasher => {
      if (supplied !== undefined) return supplied.sha256();
      const hash = bundled.create();
      return { digest: () => hash.digest(), update: (bytes) => void hash.update(bytes) };
    },
  },
);

interface Cipher {
  readonly encrypt: (text: Uint8Array) => Uint8Array;
  readonly decrypt: (sealed: Uint8Array) => Uint8Array;
}

/**
 * XChaCha20 is ChaCha20 under a key made from the first 16 bytes of the nonce: that one small
 * block is made here, and the host does the rest.
 */
const overHost = (
  host: BulkCrypto,
  key: Uint8Array,
  nonce: Uint8Array,
  beside: Uint8Array | undefined,
): Cipher => {
  const made = new Uint32Array(8);
  // copied: a view of words has to begin where a word does
  const words = (bytes: Uint8Array) => swap32IfBE(u32(Uint8Array.from(bytes)));
  hchacha(SIGMA, words(key), words(nonce.subarray(0, 16)), made);
  const own = u8(swap32IfBE(made));
  const rest = new Uint8Array(12);
  rest.set(nonce.subarray(16, 24), 4);
  return {
    decrypt: (sealed) => host.open(own, rest, sealed, beside),
    encrypt: (text) => host.seal(own, rest, text, beside),
  };
};

const SIGMA = Uint32Array.of(0x61707865, 0x3320646e, 0x79622d32, 0x6b206574);

/** XChaCha20-Poly1305, by the host's ChaCha20 where it is there and the text is large. */
export const xchacha = (key: Uint8Array, nonce: Uint8Array, beside?: Uint8Array): Cipher => {
  const small = xchacha20poly1305(key, nonce, beside);
  const host = supplied;
  if (host === undefined) return small;
  return {
    decrypt: (sealed) =>
      (sealed.length < WORTH_BYTES ? small : overHost(host, key, nonce, beside)).decrypt(sealed),
    encrypt: (text) =>
      (text.length < WORTH_BYTES ? small : overHost(host, key, nonce, beside)).encrypt(text),
  };
};
