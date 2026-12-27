import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { FILE_PART } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

import { inParts, storedStream } from "./digest.js";

/** A file as an outside store hands it back: files-sdk's own shape, as far as a server reads it. */
export interface OutsideFile {
  readonly stream: () => ReadableStream<Uint8Array>;
}

/** Where a store takes one file from somebody it does not know, as files-sdk's `signedUploadUrl` says it. */
export type SignedUpload =
  | {
      readonly method: "PUT";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly method: "POST";
      readonly url: string;
      readonly fields: Readonly<Record<string, string>>;
    };

/**
 * Where a server keeps whole files when not in its own database: any files-sdk adapter, such as
 * `s3({ bucket })`. With one that signs addresses, a device sends a file to the store and fetches
 * it from there, and the server carries none of its bytes to a device.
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
  readonly copy?: (from: string, to: string) => Promise<object | void>;
  readonly url?: (
    key: string,
    options?: { readonly expiresIn?: number; readonly responseContentDisposition?: string },
  ) => Promise<string>;
  readonly signedUploadUrl?: (
    key: string,
    options: {
      readonly expiresIn: number;
      readonly contentType?: string;
      readonly maxSize?: number;
    },
  ) => Promise<SignedUpload>;
}

/** How long an address a device was handed is good for. */
const SIGNED = Temporal.Duration.from({ minutes: 15 });
/** What a file is under while a device is still sending it to the store: never what is served. */
const arriving = (name: string): string => `${name}.arriving`;

/** The bytes of a server's files: written in parts as they arrive, and read back whole or in part. */
export interface ServedBytes extends Pick<FileStore, "held" | "append" | "read"> {
  /** A file arrived whole: puts it where whole files are kept. */
  readonly settle: (name: string, size: number, type: string) => Promise<void>;
  readonly stream: (name: string, from: number, end: number) => Promise<ReadableStream<Uint8Array>>;
  /** Copies a whole file to another name. */
  readonly copy: (from: string, to: string, size: number, type: string) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  /** Where a device may send a file itself; nothing where the store takes none that way. */
  readonly door: (name: string, ref: FileRef) => Promise<SignedUpload | undefined>;
  /** Takes in what a device sent there, under its own name; whether anything was. */
  readonly admit: (name: string, ref: FileRef) => Promise<boolean>;
  /** Where a device may fetch a whole file itself, for a while; nothing where it may not. */
  readonly address: (name: string) => Promise<string | undefined>;
  /** Moves one whole file between the database and the store; whether it was in the other one. */
  readonly move: (name: string, ref: FileRef, to: "database" | "store") => Promise<boolean>;
}

/** The parts of a file in the database: all there is where a server has no outside store. */
const inDatabase = (parts: FileStore): ServedBytes => ({
  held: parts.held,
  append: parts.append,
  read: parts.read,
  remove: parts.remove,
  settle: () => Promise.resolve(),
  stream: (name, from, end) => Promise.resolve(storedStream(parts, name, from, end)),
  copy: async (from, to) => {
    for (let at = await parts.held(to); ;) {
      const part = await parts.read(from, at, FILE_PART);
      if (part.byteLength === 0) return;
      await parts.append(to, at, part);
      at += part.byteLength;
    }
  },
  door: () => Promise.resolve(undefined),
  admit: () => Promise.resolve(false),
  address: () => Promise.resolve(undefined),
  move: () => Promise.resolve(false),
});

/** The server's own database for all of it, or for what is still arriving where there is an outside store. */
export function servedBytes(parts: FileStore, outside: OutsideStore | undefined): ServedBytes {
  const database = inDatabase(parts);
  if (outside === undefined) return database;
  const { held, remove } = parts;
  const expiresIn = SIGNED.total("seconds");
  const from = async (name: string, start: number, end: number) => {
    // one kept before this server was given a store is where it was until it is moved
    if ((await held(name)) >= end && end > 0) return storedStream(parts, name, start, end);
    // a range names its last byte, not the one after it
    return (await outside.download(name, { range: { start, end: end - 1 } })).stream();
  };
  const copy = async (source: string, to: string, size: number, type: string): Promise<void> => {
    const own = outside.copy;
    const there = own !== undefined && (await held(source)) === 0;
    const copied = there && (await Result.tryPromise(() => own.call(outside, source, to))).isOk();
    if (!copied) await outside.upload(to, await from(source, 0, size), { contentType: type });
  };
  const settle = async (name: string, size: number, type: string): Promise<void> => {
    await outside.upload(name, storedStream(parts, name, 0, size), { contentType: type });
    await remove(name);
  };
  return {
    ...database,
    settle,
    stream: from,
    copy,
    remove: async (name) => {
      await remove(name);
      await outside.delete(name);
      await Result.tryPromise(() => outside.delete(arriving(name)));
    },
    door: async (name, { size, type }) => {
      const sign = outside.signedUploadUrl;
      if (sign === undefined || size === 0) return undefined;
      const asked = { expiresIn, contentType: type };
      const signed = (options: Parameters<typeof sign>[1]) =>
        Result.tryPromise(() => sign.call(outside, arriving(name), options));
      // a store that cannot hold a sender to a size refuses to sign one; the size is checked after
      const limited = await signed({ ...asked, maxSize: size });
      return (limited.isOk() ? limited : await signed(asked)).unwrapOr(undefined);
    },
    admit: async (name, { size, type }) => {
      // taken under a name nobody was handed an address for, so it cannot change once it was read
      const taken = await Result.tryPromise(() => copy(arriving(name), name, size, type));
      if (taken.isErr()) return false;
      await Result.tryPromise(() => outside.delete(arriving(name)));
      return true;
    },
    address: async (name) => {
      const sign = outside.url;
      if (sign === undefined || (await held(name)) > 0) return undefined;
      const options = { expiresIn, responseContentDisposition: "attachment" };
      // one that cannot sign, or cannot say a file is an attachment, hands out no address
      return (await Result.tryPromise(() => sign.call(outside, name, options))).unwrapOr(undefined);
    },
    move: async (name, { size, type }, to) => {
      const here = (await held(name)) >= size;
      if (here === (to === "database")) return false;
      if (to === "store") await settle(name, size, type);
      else {
        await remove(name);
        let at = 0;
        for await (const part of inParts(await from(name, 0, size))) {
          await parts.append(name, at, part);
          at += part.byteLength;
        }
      }
      return true;
    },
  };
}
