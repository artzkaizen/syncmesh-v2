import type { Logger } from "@syncmesh/engine";
import type { RoleSet } from "@syncmesh/policy";
import type { SchemaEntry } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import { panic } from "@syncmesh/result";

import type { FilesDoorDeps } from "./door.js";
import type { ServerFiles, ServerFilesOptions } from "./server-files.js";

import { createFilesDoor } from "./door.js";
import { openServerFiles } from "./server-files.js";

const UNSAID =
  "this server keeps no files: none of its tables says which of its columns hold one. Add `files: { photo: {} }` to the table that does";

const refuse = (): never => panic(UNSAID);

/** `server.files` on a server none of whose tables names a file. */
export const NO_FILES: ServerFiles = {
  get: refuse,
  put: refuse,
  remove: refuse,
  approve: refuse,
};

export interface ServeFilesDeps extends ServerFilesOptions, Pick<FilesDoorDeps, "caller" | "path"> {
  readonly storage: { readonly driver?: SqlDriver } | undefined;
  readonly schema: {
    readonly sealedKinds: ReadonlySet<string>;
    readonly entries: readonly SchemaEntry[];
    readonly kindPath?: (kind: string) => readonly string[];
    readonly kindRoles: (kind: string) => RoleSet;
  };
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
}

/** A server's files and the address they are reached at, where a table of its schema names any. */
export async function serveFiles(deps: ServeFilesDeps) {
  const { storage, schema, caller, path, ...rest } = deps;
  const { entries, kindPath } = schema;
  const driver = storage?.driver;
  if (driver === undefined || entries.every(({ files }) => files === undefined))
    return {
      any: false,
      fileStore: deps.fileStore,
      files: NO_FILES,
      release: () => Promise.resolve(false),
      releaseAll: () => Promise.resolve(0),
      share: () => Promise.resolve(false),
      move: refuse,
      answer: () => Promise.resolve(undefined),
      close: () => undefined,
    };
  const files = await openServerFiles({
    ...rest,
    driver,
    entries,
    kindRoles: schema.kindRoles,
    isSealed: (partition) => schema.sealedKinds.has(partition.slice(0, partition.indexOf(":"))),
  });
  const answer = createFilesDoor({
    path,
    files,
    caller,
    kindPath: (kind) => kindPath?.(kind) ?? [kind],
  });
  return {
    any: true,
    fileStore: deps.fileStore,
    files,
    release: files.release,
    releaseAll: files.releaseAll,
    share: files.share,
    move: files.move,
    answer,
    close: files.close,
  };
}
