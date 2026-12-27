import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";
import type { ContentKey } from "@syncmesh/wire";

import { FILE_PART } from "@syncmesh/storage";
import { FILE_SEAL_BYTES, sealFile, type FileSeal } from "@syncmesh/wire";

import { inParts } from "./digest.js";

/** A file as it travels in one partition: as it is, or sealed under one of the partition's keys. */
export interface FileForm {
  /** What it is asked for and kept as by whoever carries it. */
  readonly ref: FileRef;
  /** The bytes that travel, read out of the plain ones this device holds. */
  readonly read: FileStore["read"];
  /** Where in those bytes to go on from, for a device that has the file up to `at`. */
  readonly from: (at: number) => number;
  /** The plain bytes from `at` on, out of what travelled from there. */
  readonly open: (travelled: ReadableStream<Uint8Array>, at: number) => AsyncIterable<Uint8Array>;
}

const plainForm = (ref: FileRef, bytes: Pick<FileStore, "read">): FileForm => ({
  ref,
  read: bytes.read,
  from: (at) => at,
  open: (travelled) => inParts(travelled),
});

const SEALED_PART = FILE_PART + FILE_SEAL_BYTES;

/** How large a file is once each of its parts is sealed. An empty one is one empty part. */
const sealedSize = (size: number): number =>
  size + Math.max(1, Math.ceil(size / FILE_PART)) * FILE_SEAL_BYTES;

const sealedForm = (seal: FileSeal, ref: FileRef, bytes: Pick<FileStore, "read">): FileForm => ({
  ref: { hash: seal.name, size: sealedSize(ref.size), type: "application/octet-stream" },
  read: async (_name, at, length) => {
    const whole = new Uint8Array(Math.max(0, Math.min(length, sealedSize(ref.size) - at)));
    for (let filled = 0; filled < whole.byteLength;) {
      const index = Math.floor((at + filled) / SEALED_PART);
      const plain = await bytes.read(ref.hash, index * FILE_PART, FILE_PART);
      const part = seal.seal(index, plain).subarray(at + filled - index * SEALED_PART);
      const taken = part.subarray(0, whole.byteLength - filled);
      // the plain bytes went away while they were being sent: what is there is all there is
      if (taken.byteLength === 0) return whole.subarray(0, filled);
      whole.set(taken, filled);
      filled += taken.byteLength;
    }
    return whole;
  },
  from: (at) => Math.floor(at / FILE_PART) * SEALED_PART,
  open: async function* (travelled, at) {
    let index = Math.floor(at / FILE_PART);
    let skip = at - index * FILE_PART;
    for await (const sealed of inParts(travelled, SEALED_PART)) {
      const plain = seal.open(index, sealed).unwrap();
      if (plain.byteLength > skip) yield plain.subarray(skip);
      skip = 0;
      index += 1;
    }
  },
});

export interface FormsDeps {
  readonly bytes: Pick<FileStore, "read">;
  readonly isSealed: (partition: string) => boolean;
  /** Every key this device holds for a sealed partition, the newest first. */
  readonly keys: (partition: string) => readonly ContentKey[];
}

/** How files travel in each partition. */
export function createForms({ bytes, isSealed, keys }: FormsDeps) {
  return {
    isSealed,
    /**
     * The forms a file may be found in, the newest first: the plain one, or in a sealed partition
     * one for each key. None while this device holds no key for it.
     */
    of: (ref: FileRef, partition: string): readonly FileForm[] =>
      isSealed(partition)
        ? keys(partition).map((key) =>
            // SAFETY: a partition a live row is in, which is its key
            sealedForm(
              sealFile(key, partition as Parameters<typeof sealFile>[1], ref.hash),
              ref,
              bytes,
            ),
          )
        : [plainForm(ref, bytes)],
  };
}

export type Forms = ReturnType<typeof createForms>;
