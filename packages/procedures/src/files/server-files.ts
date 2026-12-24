import type { Logger } from "@syncmesh/engine";
import type { RoleSet } from "@syncmesh/policy";
import type { FileRef, SchemaEntry } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";
import type { KeptFile } from "@syncmesh/storage";

import { Result, type Result as ResultType } from "@syncmesh/result";
import { MB } from "@syncmesh/schema";
import { FILE_PART, readNamedFiles, sqlFileStore } from "@syncmesh/storage";
import { openKeptFiles } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

import type { FileError } from "./errors.js";
import type { OutsideStore } from "./served-bytes.js";
import type { FileSource, StoredFile } from "./source.js";

import { createArrivals, keptName } from "./arrivals.js";
import { FileUnavailable } from "./errors.js";
import { servedBytes } from "./served-bytes.js";
import { storedFile } from "./source.js";
import { takeSource } from "./taking.js";
import { fileGate } from "./who-may.js";

/** What a server is told about files. */
export interface ServerFilesOptions {
  /** Where whole files are kept, when not in the server's database: any files-sdk adapter. */
  readonly fileStore?: OutsideStore | undefined;
  /** The largest file taken, whatever its column says. 100 MB where nothing is said. */
  readonly file?: number | undefined;
  /** How many bytes one organization may keep, everything within it included. */
  readonly perOrganization?: number | undefined;
}

export interface ServerFilesDeps extends ServerFilesOptions {
  readonly driver: SqlDriver;
  readonly entries: readonly SchemaEntry[];
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
  /** Whether a partition's rows are sealed, and so its files and what names them. */
  readonly isSealed: (partition: string) => boolean;
  readonly kindRoles: (kind: string) => RoleSet;
}

/** Where a file is fetched from the store itself, as its server says it. */
export interface FileAddress {
  /** Whether the server's store hands any file out. */
  readonly direct: boolean;
  /** This one's address, for a while; absent where the server hands it over itself. */
  readonly url?: string;
}

/** What moving a server's files did. */
export interface FilesMoved {
  readonly files: number;
  readonly bytes: number;
}

const LARGEST = 100 * MB;
/** How long a file no live row names is kept, so an undo finds it. */
const KEEP_LOOSE = Temporal.Duration.from({ hours: 24 * 30 });
const SWEEP_EVERY = Temporal.Duration.from({ hours: 1 });

const nowhere = (message: string): ResultType<never, FileUnavailable> =>
  Result.err(new FileUnavailable({ message }));

/** The files a server keeps, each under the partition a row that names it is in. */
export async function openServerFiles(deps: ServerFilesDeps) {
  const { driver, entries, now, log, isSealed, perOrganization, file: largest = LARGEST } = deps;
  const kept = await openKeptFiles(driver);
  const parts = await sqlFileStore(driver);
  const bytes = servedBytes(parts, deps.fileStore);
  const arrivals = createArrivals({ kept, bytes, largest, perOrganization, now, isSealed });
  const reviews = entries.some(({ files }) => [...(files?.values() ?? [])].some((r) => r.review));

  /** Whether a file waits for the server's own code before other devices may fetch it. */
  const waits = async ({ approved, partition, ref }: KeptFile): Promise<boolean> => {
    if (approved || !reviews) return false;
    const naming = await readNamedFiles(driver, entries, { hash: ref.hash });
    const here = naming.filter((each) => each.partition === partition);
    return here.length > 0 && here.every((each) => each.rules.review === true);
  };
  const open = ({ partition, ref }: KeptFile): StoredFile =>
    storedFile(ref, (from, end) => bytes.stream(keptName(partition, ref.hash), from, end));

  /** Marks each file by whether a live row still names it, and removes what none has for 30 days. */
  const sweep = async (): Promise<void> => {
    const at = now().epochMilliseconds;
    const named = new Set(
      (await readNamedFiles(driver, entries)).map(({ partition = "", ref }) =>
        keptName(partition, ref.hash),
      ),
    );
    for (const { partition, ref, looseSince, whole } of await kept.all()) {
      // which rows name a sealed file is not this server's to read: one that arrived is kept
      if (whole && isSealed(partition)) continue;
      const name = keptName(partition, ref.hash);
      const isNamed = named.has(name);
      if (isNamed !== (looseSince === undefined))
        await kept.loosen(partition, ref.hash, isNamed ? null : at);
      else if (looseSince !== undefined && at - looseSince >= KEEP_LOOSE.total("milliseconds")) {
        await bytes.remove(name);
        await kept.forget(partition, ref.hash);
      }
    }
  };
  const timer = setInterval(
    () =>
      void sweep().catch((cause: unknown) =>
        log.warn("storage.notice", "files no row names could not be swept", { cause }),
      ),
    SWEEP_EVERY.total("milliseconds"),
  );

  return {
    ...arrivals,
    /** A whole file in one partition, for a caller who may see that partition. */
    read: async (
      partition: string,
      hash: string,
    ): Promise<ResultType<StoredFile, FileUnavailable>> => {
      const file = await kept.get(partition, hash);
      if (file?.whole !== true) return nowhere("the server does not have this file here");
      return (await waits(file))
        ? nowhere("this file waits to be looked at before others may have it")
        : Result.ok(open(file));
    },
    allows: fileGate(driver, entries, deps.kindRoles),
    /** Where a caller who may see that partition fetches a whole file from the store itself. */
    address: async (partition: string, hash: string): Promise<FileAddress> => {
      const file = await kept.get(partition, hash);
      const direct = deps.fileStore?.url !== undefined;
      if (file?.whole !== true || (await waits(file))) return { direct };
      const url = await bytes.address(keptName(partition, hash));
      return { direct, ...(url !== undefined && { url }) };
    },
    /**
     * Moves every whole file this server keeps between its database and the store it was given,
     * one at a time, while it goes on answering. A file is read from where it is.
     */
    move: async (to: "database" | "store"): Promise<FilesMoved> => {
      if (deps.fileStore === undefined)
        throw new TypeError(
          "this server was given no `fileStore`, so there is nowhere but its database for a file to be",
        );
      let [files, moved] = [0, 0];
      for (const { partition, ref, whole } of await kept.all()) {
        if (!whole || !(await bytes.move(keptName(partition, ref.hash), ref, to))) continue;
        files += 1;
        moved += ref.size;
      }
      return { files, bytes: moved };
    },
    /** A file this server keeps, in whichever partition. */
    get: async ({
      hash,
    }: Pick<FileRef, "hash">): Promise<ResultType<StoredFile, FileUnavailable>> => {
      const file = (await kept.homes(hash)).find((each) => each.whole);
      return file === undefined
        ? nowhere("the server does not have this file")
        : Result.ok(open(file));
    },
    /** Keeps a file in one partition, for a row that is to name it there. */
    put: async (
      source: FileSource,
      { partition }: { readonly partition: string },
    ): Promise<ResultType<FileRef, FileError>> => {
      const taken = await takeSource(source, parts, largest);
      if (taken.isErr()) return taken;
      const ref = taken.value;
      const put = await Result.gen(async function* () {
        for (let at = 0, whole = false; !whole;) {
          const part = await parts.read(ref.hash, at, FILE_PART);
          const now_ = yield* Result.await(arrivals.take(partition, ref, at, part));
          at = now_.held;
          ({ whole } = now_);
        }
        return Result.ok(ref);
      });
      await parts.remove(ref.hash);
      return put;
    },
    /** Keeps a file one partition has in another too, for a row that is moved there; whether it does. */
    share: async (hash: string, from: string, to: string): Promise<boolean> => {
      const file = await kept.get(from, hash);
      if (file?.whole !== true) return false;
      if ((await kept.get(to, hash))?.whole === true) return true;
      for (let at = 0, whole = false; !whole;) {
        const end = Math.min(at + FILE_PART, file.ref.size);
        const part = await new Response(await open(file)["~part"](at, end)).arrayBuffer();
        const taken = await arrivals.take(to, file.ref, at, new Uint8Array(part));
        if (taken.isErr()) return false;
        ({ held: at, whole } = taken.value);
      }
      if (file.approved) await kept.approve(hash);
      return true;
    },
    /** Takes a file away from every partition at once. A row that names it reads as unavailable. */
    remove: async ({ hash }: Pick<FileRef, "hash">): Promise<void> => {
      for (const { partition } of await kept.homes(hash)) {
        await bytes.remove(keptName(partition, hash));
        await kept.forget(partition, hash);
      }
    },
    /** Takes a file from one partition where no live row there names it any longer; whether it did. */
    release: async (partition: string, hash: string): Promise<boolean> => {
      const naming = await readNamedFiles(driver, entries, { hash });
      if (naming.some((each) => each.partition === partition)) return false;
      if ((await kept.get(partition, hash)) === undefined) return false;
      await bytes.remove(keptName(partition, hash));
      await kept.forget(partition, hash);
      return true;
    },
    /** Takes every file from one partition, which is gone; answers how many there were. */
    releaseAll: async (partition: string): Promise<number> => {
      const here = (await kept.all()).filter((each) => each.partition === partition);
      for (const { ref } of here) {
        await bytes.remove(keptName(partition, ref.hash));
        await kept.forget(partition, ref.hash);
      }
      return here.length;
    },
    /** Lets other devices fetch a file whose column asks for a review first. */
    approve: ({ hash }: Pick<FileRef, "hash">): Promise<void> => kept.approve(hash),
    sweep,
    close: (): void => clearInterval(timer),
  };
}

export type OpenServerFiles = Awaited<ReturnType<typeof openServerFiles>>;

/** `server.files`: the files the server keeps, for its own code. */
export type ServerFiles = Pick<OpenServerFiles, "get" | "put" | "remove" | "approve">;
