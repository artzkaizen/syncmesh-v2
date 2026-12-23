import type { FileStore } from "@syncmesh/storage";

import { FILE_PART } from "@syncmesh/storage";

import { storedStream } from "./digest.js";

/** A file as an outside store hands it back: files-sdk's own shape, as far as a server reads it. */
export interface OutsideFile {
  readonly stream: () => ReadableStream<Uint8Array>;
}

/**
 * Where a server keeps whole files when not in its own database: any files-sdk adapter, such as
 * `s3({ bucket })`.
 */
export interface OutsideStore {
  readonly upload: (
    key: string,
    body: ReadableStream<Uint8Array>,
    options?: { readonly contentType?: string },
  ) => Promise<object | void>;
  readonly download: (
    key: string,
    options?: { readonly range?: { readonly start: number; readonly end?: number } },
  ) => Promise<OutsideFile>;
  readonly delete: (key: string) => Promise<object | void>;
}

/** The bytes of a server's files: written in parts as they arrive, and read back whole or in part. */
export interface ServedBytes extends Pick<FileStore, "held" | "append" | "read"> {
  /** A file arrived whole: puts it where whole files are kept. */
  readonly settle: (name: string, size: number, type: string) => Promise<void>;
  readonly stream: (name: string, from: number, end: number) => Promise<ReadableStream<Uint8Array>>;
  /** Copies a whole file to another name. */
  readonly copy: (from: string, to: string, size: number, type: string) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
}

/** The server's own database for all of it, or for what is still arriving where there is an outside store. */
export function servedBytes(parts: FileStore, outside: OutsideStore | undefined): ServedBytes {
  const { held, append, read, remove } = parts;
  if (outside === undefined)
    return {
      held,
      append,
      read,
      remove,
      settle: () => Promise.resolve(),
      stream: (name, from, end) => Promise.resolve(storedStream(parts, name, from, end)),
      copy: async (from, to) => {
        for (let at = await held(to); ;) {
          const part = await read(from, at, FILE_PART);
          if (part.byteLength === 0) return;
          await append(to, at, part);
          at += part.byteLength;
        }
      },
    };
  const from = async (name: string, start: number, end: number) =>
    // a range names its last byte, not the one after it
    (await outside.download(name, { range: { start, end: end - 1 } })).stream();
  return {
    held,
    append,
    read,
    settle: async (name, size, type) => {
      await outside.upload(name, storedStream(parts, name, 0, size), { contentType: type });
      await remove(name);
    },
    stream: from,
    copy: async (source, to, size, type) => {
      await outside.upload(to, await from(source, 0, size), { contentType: type });
    },
    remove: async (name) => {
      await remove(name);
      await outside.delete(name);
    },
  };
}
