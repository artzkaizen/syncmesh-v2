import type { Blobs } from "@syncmesh/client";
import type { Result as ResultType } from "@syncmesh/result";
import type { BlobHash } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";

import { asError } from "../errors.js";

/**
 * A file's bytes as this device names them: by their hash, with their size, and with the type
 * and the name the source said it had, where it said.
 */
export interface FileRef {
  readonly hash: BlobHash;
  readonly size: number;
  /** The media type a `File` or `Blob` carried; absent for bare bytes, and for one that named none. */
  readonly type?: string;
  /** The name a `File` carried. */
  readonly name?: string;
}

/** What `client.files.put` takes: a `File` or `Blob` as a form or a drop hands it over, or bare bytes. */
export type FileSource = Uint8Array | Blob;

/** A source's bytes, and what it says of itself beside them. */
export async function readSource(source: FileSource) {
  if (source instanceof Uint8Array) return { bytes: source, said: {} };
  const said = {};
  if (source.type !== "") Object.assign(said, { type: source.type });
  // SAFETY: a `File` is a `Blob` with a name, read as the one member it adds
  const { name } = source as Partial<Pick<File, "name">>;
  if (name !== undefined && name !== "") Object.assign(said, { name });
  return { bytes: new Uint8Array(await source.arrayBuffer()), said };
}

/** Bytes too large for a row. `fits` and the rest of section 15.4 are not built. */
export interface Files {
  readonly put: (source: FileSource) => Promise<ResultType<FileRef, Error>>;
  readonly get: (ref: Pick<FileRef, "hash">) => Promise<ResultType<Uint8Array, Error>>;
  /** Exempts a file from being dropped to make room. */
  readonly keep: (ref: Pick<FileRef, "hash">) => void;
  readonly release: (ref: Pick<FileRef, "hash">) => void;
}

/** `client.files` on the device that holds the copy: today's blobs, under the names files have. */
export const deviceFiles = (opened: Promise<{ readonly blobs: Blobs }>): Files => ({
  put: async (source) => {
    const read = await Result.tryPromise({ try: () => readSource(source), catch: asError });
    if (read.isErr()) return Result.err(read.error);
    const { bytes, said } = read.value;
    const kept = await Result.tryPromise({
      try: async () => (await opened).blobs.put(bytes),
      catch: asError,
    });
    return kept
      .andThen((inner) => inner.mapError(asError))
      .map((hash) => ({ hash, size: bytes.byteLength, ...said }));
  },
  get: async (ref) => {
    const fetched = await Result.tryPromise({
      try: async () => (await opened).blobs.fetch(ref.hash),
      catch: asError,
    });
    return fetched.andThen((inner) => inner.mapError(asError));
  },
  keep: (ref) => void opened.then((mesh) => mesh.blobs.retain(ref.hash)).catch(() => undefined),
  release: (ref) => void opened.then((mesh) => mesh.blobs.release(ref.hash)).catch(() => undefined),
});
