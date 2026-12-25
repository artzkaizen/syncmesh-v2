import type { FileError, FileSource, FileStanding, Files } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { FileRef, SchemaEntry } from "@syncmesh/schema";

import {
  FileFailed,
  FileNotAccepted,
  FileTooLarge,
  FileUnavailable,
  fitsColumn,
  storedFile,
} from "@syncmesh/procedures/device";

import type { FileHanded, FileReading, MemberBody } from "./member-protocol.js";
import type { MeshWire } from "./wire.js";

import { ONLY_HERE } from "./member-protocol.js";
import { askResult, reviveFailure } from "./remote-members.js";

const WAITING: FileStanding = {
  status: "not-fetched",
  progress: 0,
  error: undefined,
  onServer: false,
};

const revive = ({ error, ...standing }: FileReading): FileStanding => ({
  ...standing,
  error: error === undefined ? undefined : reviveFailure(error),
});

/** What crosses to the device: a stream is gathered first, because it cannot be read twice. */
const crossing = (source: FileSource): Promise<Uint8Array | Blob> =>
  source instanceof ReadableStream ? new Response(source).blob() : Promise.resolve(source);

/** One file this tab follows. */
interface Followed {
  standing: FileStanding;
  readonly listeners: Set<() => void>;
}

/** `client.files` in a tab: the bytes are kept and fetched by the device that holds the copy. */
export function remoteFiles(
  wire: Pick<MeshWire, "ask" | "onMember">,
  entries: readonly SchemaEntry[],
  onLinked?: (listener: () => void) => () => void,
): Files {
  const followed = new Map<string, Followed>();
  const asked = async <T>(body: MemberBody): Promise<ResultType<T, FileError>> =>
    (await askResult<T>(wire, body)).mapError((error) => {
      // the device answers with a file's own failures; anything else is the port's
      const own = [FileFailed, FileNotAccepted, FileTooLarge, FileUnavailable].find(
        (kind) => error instanceof kind,
      );
      if (own === undefined) return new FileFailed({ message: error.message, cause: error });
      // SAFETY: an instance of one of the four classes `FileError` is
      return error as FileError;
    });
  const heard = (hash: string, reading: FileReading): void => {
    const file = followed.get(hash);
    if (file === undefined) return;
    file.standing = revive(reading);
    for (const listener of file.listeners) listener();
  };
  const follow = (hash: string): void =>
    void wire
      .ask<FileReading>({ kind: "file", verb: "follow", hash })
      .then((reading) => heard(hash, reading))
      .catch(() => undefined);
  const counting = new Set<() => void>();
  let onlyHere = 0;
  const counted = (count: number): void => {
    if (count === onlyHere) return;
    onlyHere = count;
    for (const listener of counting) listener();
  };
  const count = (): void =>
    void wire
      .ask<number>({ kind: "file", verb: "count" })
      .then(counted)
      .catch(() => undefined);
  wire.onMember((push) => {
    if (push.member !== "file") return;
    if (push.key === ONLY_HERE) return counted(Number(push.payload));
    // SAFETY: the host posts a file push with its own reading of that file
    heard(push.key, push.payload as FileReading);
  });
  // another host holds the copy now, and has not been told what this tab follows
  onLinked?.(() => {
    for (const hash of followed.keys()) follow(hash);
    if (counting.size > 0) count();
  });
  const say = (verb: "keep" | "release" | "unfollow", hash: string): void =>
    void wire.ask({ kind: "file", verb, hash }).catch(() => undefined);
  return {
    put: async (source) =>
      asked<FileRef>({ kind: "file", verb: "put", source: await crossing(source) }),
    fits: (source, column) => Promise.resolve(fitsColumn(entries, source, column)),
    get: async ({ hash }) =>
      (await asked<FileHanded>({ kind: "file", verb: "get", hash })).map(
        ({ blob, type, name }) => ({
          ...storedFile(
            { size: blob.size, type, ...(name !== undefined && { name }) },
            (from, end) => Promise.resolve(blob.slice(from, end).stream()),
          ),
          blob: () => Promise.resolve(blob),
        }),
      ),
    keep: ({ hash }) => say("keep", hash),
    release: ({ hash }) => say("release", hash),
    "~standing": ({ hash }) => followed.get(hash)?.standing ?? WAITING,
    "~onlyHere": {
      get: () => onlyHere,
      subscribe: (listener) => {
        counting.add(listener);
        if (counting.size === 1) count();
        return () => void counting.delete(listener);
      },
    },
    "~address": ({ hash }) =>
      wire
        .ask<string | null>({ kind: "file", verb: "address", hash })
        .then((address) => address ?? undefined)
        .catch(() => undefined),
    "~follow": ({ hash }, listener) => {
      const file = followed.get(hash) ?? { standing: WAITING, listeners: new Set() };
      followed.set(hash, file);
      file.listeners.add(listener);
      if (file.listeners.size === 1) follow(hash);
      return () => {
        if (!file.listeners.delete(listener) || file.listeners.size > 0) return;
        followed.delete(hash);
        say("unfollow", hash);
      };
    },
  };
}
