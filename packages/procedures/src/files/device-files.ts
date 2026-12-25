import type { Mesh } from "@syncmesh/client";
import type { FoldBatch, Logger } from "@syncmesh/engine";
import type { FileRef, SchemaEntry } from "@syncmesh/schema";
import type { FileStore, SqlDriver } from "@syncmesh/storage";
import type { HeldFile, HeldFiles } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import { belongsTo } from "@syncmesh/engine";
import { Result, type Result as ResultType } from "@syncmesh/result";
import { GB, MB } from "@syncmesh/schema";
import { openHeldFiles } from "@syncmesh/storage";

import type { FileError } from "./errors.js";
import type { SendUnder } from "./server-line.js";
import type { FileSource, StoredFile } from "./source.js";

import { storedStream } from "./digest.js";
import { FileUnavailable } from "./errors.js";
import { createForms, type Forms } from "./forms.js";
import { createMoving } from "./moving.js";
import { followNaming } from "./naming.js";
import { openPeerLine, type PeerLineDeps } from "./peer-line.js";
import { openRelayLine } from "./relay-line.js";
import { createRoom } from "./room.js";
import { openServerLine } from "./server-line.js";
import { storedFile } from "./source.js";
import { HERE, NOT_FETCHED, REMOVED, createStandings, type FileStanding } from "./standing.js";
import { takeSource } from "./taking.js";
import { createTransfers } from "./transfers.js";

/** What a device takes and keeps of files. */
export interface FileLimits {
  /** The largest file `put` takes. 100 MB where nothing is said. */
  readonly file?: number | undefined;
  /** How many bytes of files this device keeps. 2 GB where nothing is said. */
  readonly onDevice?: number | undefined;
}

export interface DeviceFilesDeps {
  readonly mesh: Pick<
    Mesh,
    "engine" | "direct" | "grants" | "status" | "transports" | "schema" | "internal"
  >;
  readonly driver: SqlDriver;
  readonly entries: readonly SchemaEntry[];
  readonly bytes: FileStore;
  /** Sends a request under the server's sync path; absent on a client with no server. */
  readonly send?: SendUnder | undefined;
  readonly limits?: FileLimits | undefined;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
}

const LARGEST = 100 * MB;
const ON_DEVICE = 2 * GB;

/** A file on this device, as the app reads it. */
const openFile = ({ ref }: HeldFile, bytes: FileStore): StoredFile => {
  const { hash, type } = ref;
  const { blob, url } = bytes;
  return {
    ...storedFile(ref, (from, end) => Promise.resolve(storedStream(bytes, hash, from, end))),
    ...(blob !== undefined && { blob: () => blob(hash, type) }),
    ...(url !== undefined && { url: () => url(hash) }),
  };
};

/** What another device may be read out of a file it asks for: it belongs there, and this device had the file there. */
const findServed =
  (grants: Pick<Mesh["grants"], "get">, held: HeldFiles, forms: Forms): PeerLineDeps["find"] =>
  (peer, name, partition) => {
    const grant = grants.get(peer);
    if (grant === undefined) return undefined;
    const { account, partitions, within } = grant;
    if (!belongsTo({ account, claims: {}, partitions, within }, partition)) return undefined;
    // a sealed file goes by a name only its key makes, so each this device has there is tried
    for (const file of forms.isSealed(partition) ? held.all() : [held.get(name)]) {
      if (file?.whole !== true || !file.homes.has(partition)) continue;
      const form = forms.of(file.ref, partition).find(({ ref }) => ref.hash === name);
      if (form !== undefined) return form.read;
    }
    return undefined;
  };

/**
 * The files of one device: what it was given and what its rows name, brought here, handed to the
 * server and to the devices beside it, and dropped when there is no room or no row for them.
 */
export async function openDeviceFiles(deps: DeviceFilesDeps) {
  const { mesh, driver, entries, bytes, now, log } = deps;
  const { file: largest = LARGEST, onDevice = ON_DEVICE } = deps.limits ?? {};
  const held = await openHeldFiles(driver);
  const naming = followNaming(driver, entries);
  const standings = createStandings();
  const stopping = new AbortController();
  const forms = createForms({
    bytes,
    isSealed: (partition) =>
      mesh.schema.sealedKinds.has(partition.slice(0, partition.indexOf(":"))),
    keys: mesh.internal.contentKeys,
  });
  const peers = openPeerLine({
    direct: mesh.direct,
    find: findServed(mesh.grants, held, forms),
  });
  const server =
    deps.send === undefined ? openRelayLine(mesh.transports.list) : openServerLine(deps.send);
  const transfers = createTransfers({
    bytes,
    held,
    peers,
    server,
    forms,
    signal: stopping.signal,
    asked: standings.asked,
    onProgress: (hash, progress) =>
      standings.stand(hash, { status: "fetching", progress, error: undefined }),
  });
  const room = createRoom({ bytes, held, naming, standings, budget: onDevice, now });
  const moving = createMoving({
    bytes,
    held,
    naming,
    standings,
    room,
    server,
    fetch: transfers.fetch,
    forms,
    now,
    log,
  });

  /** What rows changed: which files they name now, and which of those this device may hand on. */
  const changed = async (batch: Pick<FoldBatch, "source" | "writeKeys">): Promise<void> => {
    // SAFETY: a table's name and a row's key are their own text
    const keys = batch.writeKeys as ReadonlyMap<string, ReadonlySet<string>>;
    const found = await naming.read(keys);
    for (const { ref, partition } of found) {
      const file = held.get(ref.hash);
      // a row this device wrote speaks for the bytes it holds; one from elsewhere gives it nothing
      if (batch.source === "local" && partition !== undefined && file?.whole === true)
        await held.home(ref.hash, partition, file.homes.get(partition) ?? false);
    }
    standings.tell();
    if (found.length > 0) moving.work();
  };
  /** What a write left between its row and its files when this device last stopped. */
  const recover = async (): Promise<void> => {
    for (const { ref, partition } of await naming.read()) {
      const file = held.get(ref.hash);
      if (file?.mine === true && file.homes.size === 0 && partition !== undefined)
        await held.home(ref.hash, partition, false);
    }
    standings.tell();
    moving.work();
  };
  const unread = (cause: unknown): void =>
    log.warn("storage.notice", "the files a row names could not be read", { cause });
  let order = naming.any ? recover().catch(unread) : Promise.resolve();
  const offs = [
    mesh.status.subscribe(moving.reached),
    mesh.transports.onLinkEvent(moving.reached),
    mesh.engine.onFoldBatch((batch) => {
      if (naming.any) order = order.then(() => changed(batch)).catch(unread);
    }),
  ];

  const standing = ({ hash }: Pick<FileRef, "hash">): FileStanding => {
    const file = held.get(hash);
    const unnamed = naming.any && naming.of(hash).length === 0;
    const found =
      file?.whole === true ? HERE : (standings.of(hash) ?? (unnamed ? REMOVED : NOT_FETCHED));
    return { ...found, onServer: [...(file?.homes.values() ?? [])].some(Boolean) };
  };

  return {
    put: async (source: FileSource): Promise<ResultType<FileRef, FileError>> => {
      const taken = await takeSource(source, bytes, largest);
      if (taken.isErr()) return taken;
      await held.learn(taken.value, now().epochMilliseconds);
      await held.note(taken.value.hash, { whole: true, mine: true });
      standings.tell();
      return taken;
    },
    /** The file, brought here first where it is not. */
    get: async (ref: Pick<FileRef, "hash">): Promise<ResultType<StoredFile, FileError>> => {
      const named = naming.of(ref.hash)[0]?.ref;
      if (held.get(ref.hash)?.whole !== true && named !== undefined) {
        const done = standings.ask(ref.hash);
        await moving.bring(named);
        done();
      }
      const file = held.get(ref.hash);
      if (file?.whole === true) return Result.ok(openFile(file, bytes));
      const { error } = standing(ref);
      const message =
        named === undefined
          ? "no row on this device names this file"
          : (error?.message ?? "nobody in reach has this file");
      return Result.err(new FileUnavailable({ message }));
    },
    /** Keeps a file on this device whatever the budget says, or lets it go again. */
    keep: async (ref: Pick<FileRef, "hash">, kept: boolean): Promise<void> => {
      const named = naming.of(ref.hash)[0]?.ref;
      if (named !== undefined) await held.learn(named, now().epochMilliseconds);
      await held.note(ref.hash, { kept });
      moving.work();
    },
    standing,
    /** How many files a row names that were put here and that nobody else has yet. */
    onlyHere: (): number =>
      held
        .all()
        .filter(
          ({ ref, whole, mine, homes }) =>
            whole && mine && naming.of(ref.hash).length > 0 && ![...homes.values()].some(Boolean),
        ).length,
    /** Calls `listener` each time how any file stands has moved. */
    subscribe: standings.subscribe,
    /** Where a page shows a file from while it is not here; nothing where the server has no such place. */
    address: async ({ hash }: Pick<FileRef, "hash">): Promise<string | undefined> => {
      for (const { partition } of naming.of(hash)) {
        // what a sealed partition's files are at an address is not the file
        if (partition === undefined || forms.isSealed(partition)) continue;
        const url = await server.address(partition, { hash });
        if (url !== undefined) return url;
      }
      return undefined;
    },
    /** Follows one file, and has it fetched for as long as anybody does. */
    follow: (ref: Pick<FileRef, "hash">, listener: () => void): (() => void) => {
      const done = standings.ask(ref.hash);
      const off = standings.subscribe(listener);
      if (held.get(ref.hash)?.whole !== true) moving.work();
      return () => {
        off();
        done();
      };
    },
    close: async (): Promise<void> => {
      stopping.abort();
      for (const off of offs) off();
      peers.close();
      await order;
      await moving.stop();
    },
  };
}

export type DeviceFiles = Awaited<ReturnType<typeof openDeviceFiles>>;
