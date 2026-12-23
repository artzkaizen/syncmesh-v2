import type { PartitionKey } from "@syncmesh/kernel";

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Result } from "@syncmesh/result";

import { bytesToHex } from "./hex.js";
import { CONTENT_KEY_BYTES, SealFailed, type ContentKey } from "./sealing.js";

/** What sealing adds to each part of a file. */
export const FILE_SEAL_BYTES = 16;
const NONCE_BYTES = 24;

/** One file of a sealed partition, as every carrier has it: a name that says nothing, and sealed parts. */
export interface FileSeal {
  /** What the sealed bytes are kept and asked for under: 64 hexadecimal digits, as a hash is. */
  readonly name: string;
  readonly seal: (index: number, part: Uint8Array) => Uint8Array;
  /** The part behind a seal; a wrong key, changed bytes and a part of another place look the same. */
  readonly open: (index: number, sealed: Uint8Array) => Result<Uint8Array, SealFailed>;
}

const encoder = new TextEncoder();

/**
 * Seals one file under a partition's content key, a part at a time.
 *
 * The key and the name are both made from the content key and the hash of the plain bytes, so two
 * devices that hold the same file seal it to the same bytes: one can go on with what the other
 * began, and a part asked for twice comes back the same. A part's place is its nonce. That is safe
 * because the key is this file's alone, and there is one file with this hash.
 */
export function sealFile(key: ContentKey, partition: PartitionKey, hash: string): FileSeal {
  const made = (use: string): Uint8Array =>
    hkdf(sha256, key, undefined, encoder.encode(`syncmesh file ${use} ${hash}`), CONTENT_KEY_BYTES);
  const own = made("bytes");
  const cipher = (index: number) => {
    const nonce = new Uint8Array(NONCE_BYTES);
    new DataView(nonce.buffer).setBigUint64(NONCE_BYTES - 8, BigInt(index));
    return xchacha20poly1305(own, nonce, encoder.encode(partition));
  };
  return {
    name: bytesToHex(made("name")),
    seal: (index, part) => cipher(index).encrypt(part),
    open: (index, sealed) =>
      Result.try({
        try: () => cipher(index).decrypt(sealed),
        catch: () =>
          new SealFailed({ message: "this part of a file does not open under that key" }),
      }),
  };
}
