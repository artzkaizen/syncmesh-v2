import type { Result as ResultType } from "@syncmesh/result";
import type { FileRef, SchemaEntry } from "@syncmesh/schema";
import type { Column } from "drizzle-orm";

import { Result } from "@syncmesh/result";
import { fileProblem, readFileRef } from "@syncmesh/schema";
import { getColumnTable, getTableUniqueName } from "drizzle-orm";

import type { DeviceFiles } from "../files/device-files.js";
import type { FileError } from "../files/errors.js";
import type { FileSource, StoredFile } from "../files/source.js";
import type { FileStanding } from "../files/standing.js";
import type { Watched } from "./client.js";
import type { WriteFiles } from "./write.js";

import { asError } from "../errors.js";
import { FileFailed, FileNotAccepted, FileTooLarge } from "../files/errors.js";
import { readSource } from "../files/source.js";

/** `client.files`: the bytes a row names, taken on this device and moved beside the rows. */
export interface Files {
  /**
   * Copies a file into this device's own store, and answers what to write into the row. Nothing is
   * sent yet: the bytes follow the write that names them.
   *
   * @example
   * const photo = (await client.files.put(file)).unwrap();
   * await api.notes.add({ id, body, photo });
   */
  readonly put: (source: FileSource) => Promise<ResultType<FileRef, FileError>>;
  /**
   * Whether a column would take a file, before any of it is copied.
   *
   * @param column The Drizzle column a row would name it in: `notes.photo`.
   */
  readonly fits: (source: FileSource, column: Column) => Promise<ResultType<void, FileError>>;
  /** The file, fetched first where it is not on this device. */
  readonly get: (ref: Pick<FileRef, "hash">) => Promise<ResultType<StoredFile, FileError>>;
  /** Keeps a file on this device whatever the budget says. */
  readonly keep: (ref: Pick<FileRef, "hash">) => void;
  readonly release: (ref: Pick<FileRef, "hash">) => void;
  /** Adapter surface: how a file stands here now. */
  readonly "~standing": (ref: Pick<FileRef, "hash">) => FileStanding;
  /** Adapter surface: follows one file, which is fetched for as long as anybody does. */
  readonly "~follow": (ref: Pick<FileRef, "hash">, listener: () => void) => () => void;
  /** Adapter surface: how many files put here nobody else has yet, though a row names them. */
  readonly "~onlyHere": Watched<number>;
  /** Adapter surface: where a page shows a file from while it is not on this device, where the server has such a place. */
  readonly "~address": (ref: Pick<FileRef, "hash">) => Promise<string | undefined>;
}

/** Whether a column of this schema takes a file, by what the file says of itself. */
export function fitsColumn(
  entries: readonly SchemaEntry[],
  source: FileSource,
  column: Column,
): ResultType<void, FileError> {
  const table = getTableUniqueName(getColumnTable(column));
  const entry = entries.find(
    (each) => `${each.table.relation ?? `public.${each.table.name}`}` === table,
  );
  const rules = entry?.files?.get(column.name);
  if (rules === undefined)
    return Result.err(
      new FileNotAccepted({ message: `${table}.${column.name} is not declared to hold a file` }),
    );
  const { size = 0, type } = readSource(source);
  const why = fileProblem(rules, { size, type });
  if (why === undefined) return Result.ok(undefined);
  const tooLarge = rules.maxBytes !== undefined && size > rules.maxBytes;
  return Result.err(
    tooLarge ? new FileTooLarge({ message: why }) : new FileNotAccepted({ message: why }),
  );
}

const WAITING: FileStanding = {
  status: "not-fetched",
  progress: 0,
  error: undefined,
  onServer: false,
};

const failed = (cause: unknown): FileFailed =>
  new FileFailed({
    message: `this device's files could not be reached: ${asError(cause).message}`,
    cause,
  });

/** `client.files` on the device that holds the copy, whose store opens with it. */
export function deviceFiles(opened: Promise<DeviceFiles>, entries: readonly SchemaEntry[]) {
  let ready: DeviceFiles | undefined;
  opened.then(
    (files) => (ready = files),
    () => undefined,
  );
  const reach = async <T>(
    use: (files: DeviceFiles) => Promise<ResultType<T, FileError>>,
  ): Promise<ResultType<T, FileError>> => {
    const reached = await Result.tryPromise({ try: async () => use(await opened), catch: failed });
    return reached.andThen((inner) => inner);
  };
  /** A subscription to the files, begun now or once they are open. */
  const attached = (
    attach: (files: DeviceFiles) => () => void,
    listener: () => void,
  ): (() => void) => {
    if (ready !== undefined) return attach(ready);
    let off = (): void => undefined;
    let over = false;
    void opened
      .then((files) => {
        if (over) return;
        off = attach(files);
        listener();
      })
      .catch(() => undefined);
    return () => {
      over = true;
      off();
    };
  };
  const keep = ({ hash }: Pick<FileRef, "hash">, kept: boolean): void =>
    void opened.then((files) => files.keep({ hash }, kept)).catch(() => undefined);
  const surface: Files = {
    put: (source) => reach((files) => files.put(source)),
    fits: (source, column) => Promise.resolve(fitsColumn(entries, source, column)),
    get: (ref) => reach((files) => files.get(ref)),
    keep: (ref) => keep(ref, true),
    release: (ref) => keep(ref, false),
    "~standing": (ref) => ready?.standing(ref) ?? WAITING,
    "~follow": (ref, listener) => attached((files) => files.follow(ref, listener), listener),
    "~onlyHere": {
      get: () => ready?.onlyHere() ?? 0,
      subscribe: (listener) => attached((files) => files.subscribe(listener), listener),
    },
    "~address": (ref) => opened.then((files) => files.address(ref)).catch(() => undefined),
  };
  return { surface, close: async (): Promise<void> => ready?.close() };
}

/** A client's files as a write's status reads them: which ones it names, and how each stands. */
export const writeFiles = (
  files: Files | undefined,
  entries: readonly SchemaEntry[],
): WriteFiles | undefined =>
  files && {
    ...files,
    named: (changes) =>
      changes.flatMap(({ table, row }) => {
        const held = entries.find((entry) => String(entry.table.name) === table)?.files;
        return [...(held?.keys() ?? [])].flatMap((column) => readFileRef(row?.[column]) ?? []);
      }),
  };
