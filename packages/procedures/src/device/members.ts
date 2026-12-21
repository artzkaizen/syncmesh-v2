import type { Blobs, Mesh, RecoveryView, Topic, Topics } from "@syncmesh/client";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap, PresenceTopic } from "@syncmesh/schema";
import type { BlobHash } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";

import type { Active } from "./active.js";

import { partitionField } from "../acting.js";
import { asError } from "../errors.js";

/** A file's bytes as this device names them: by their hash, with their size. */
export interface FileRef {
  readonly hash: BlobHash;
  readonly size: number;
}

/** Bytes too large for a row. `fits` and the rest of section 15.4 are not built. */
export interface Files {
  readonly put: (source: Uint8Array) => Promise<ResultType<FileRef, Error>>;
  readonly get: (ref: Pick<FileRef, "hash">) => Promise<ResultType<Uint8Array, Error>>;
  /** Exempts a file from being dropped to make room. */
  readonly keep: (ref: Pick<FileRef, "hash">) => void;
  readonly release: (ref: Pick<FileRef, "hash">) => void;
}

/** Which document: a row's key, and the column that holds it. */
export interface DocumentAddress {
  readonly table: string;
  readonly key: string;
  readonly column: string;
}

/**
 * A document column, open: the library's own document as `value`, edited with the library's own
 * API. What is committed is sent after a pause in the typing, and on `flush` and `close`.
 */
export interface OpenDocument<D> {
  readonly value: D;
  readonly address: DocumentAddress;
  readonly status: () => "current" | "behind" | "invalidated";
  /** Called after somebody else's edit was applied, and when the status moves. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly flush: () => Promise<ResultType<void, Error>>;
  /** Flushes, then lets this handle go. */
  readonly close: () => Promise<ResultType<void, Error>>;
}

/** One row's document column, by address: what `useDocument` takes. The same object for the same address. */
export interface DocumentRef<D> {
  readonly address: DocumentAddress;
  readonly open: () => Promise<ResultType<OpenDocument<D>, Error>>;
}

/** Opens a document column for editing. */
export interface Documents {
  readonly ref: <D>(address: DocumentAddress) => DocumentRef<D>;
  readonly open: <D>(address: DocumentAddress) => Promise<ResultType<OpenDocument<D>, Error>>;
}

/**
 * What is stuck on this device and what can be done about it. The engine's own view, with the
 * two answers a tab cannot have at once given as promises.
 */
export interface Recovery extends Pick<
  RecoveryView,
  | "list"
  | "explain"
  | "stranded"
  | "run"
  | "belowFloor"
  | "onBelowFloor"
  | "torn"
  | "onTorn"
  | "acceptTorn"
  | "rebuild"
> {
  /** The stuck event as the bytes it arrived as. It contains application data. */
  readonly export: (
    ...args: Parameters<RecoveryView["export"]>
  ) => Promise<ReturnType<RecoveryView["export"]>>;
  readonly acceptState: (
    ...args: Parameters<RecoveryView["acceptState"]>
  ) => Promise<ReturnType<RecoveryView["acceptState"]>>;
}

/** Presence, per topic the schema declared: one topic in the partition a call names, or the active one. */
export type Presence<PC extends PresenceMap> = {
  readonly [K in keyof PC]: (input?: Readonly<Record<string, string>>) => Topics<PC>[K];
};

/** The members of a client that reach past its tables: who is here, files, documents, what is stuck. */
export interface Members<PC extends PresenceMap> {
  /** Who is here right now, per topic the schema declared; never stored. */
  readonly presence: Presence<PC>;
  readonly files: Files;
  readonly documents: Documents;
  readonly recovery: Recovery;
}

const NOBODY: readonly never[] = [];

export interface PresenceDeps<PC extends PresenceMap> {
  readonly topics: readonly PresenceTopic[];
  readonly active: Pick<Active, "get" | "subscribe">;
  /** The topics of one partition, once they can be reached; `undefined` before that. */
  readonly at: (partition: string) => Topics<PC> | undefined;
  /** Calls back once `at` can answer; answers what stops waiting. */
  readonly whenReached: (listener: () => void) => () => void;
}

/**
 * One topic that follows where it points: the partition a call named, or whichever is active.
 * A value set before the topic can be reached is kept, the last one only, and sent once it can.
 */
function followingTopic<V>(
  resolve: () => Topic<V> | undefined,
  deps: Pick<PresenceDeps<PresenceMap>, "active" | "whenReached">,
) {
  let wanted: { readonly value: V } | undefined;
  const settle = (): void => {
    const topic = resolve();
    if (topic === undefined || wanted === undefined) return;
    topic.set(wanted.value);
    wanted = undefined;
  };
  const topic: Topic<V> = {
    set: (value) => {
      wanted = { value };
      settle();
    },
    clear: () => {
      wanted = undefined;
      resolve()?.clear();
    },
    peers: () => resolve()?.peers() ?? NOBODY,
    subscribe: (listener) => {
      let off = resolve()?.subscribe(listener);
      const moved = (): void => {
        off?.();
        off = resolve()?.subscribe(listener);
        settle();
        listener();
      };
      const offActive = deps.active.subscribe(moved);
      const offReached = deps.whenReached(moved);
      return () => {
        off?.();
        offActive();
        offReached();
      };
    },
  };
  return { topic, settle };
}

/**
 * `client.presence`: per declared topic, a call that answers the topic of one partition. The same
 * input answers the same object, so a component may ask on every render.
 */
export function createPresence<PC extends PresenceMap>(deps: PresenceDeps<PC>): Presence<PC> {
  const held = new Map<string, ReturnType<typeof followingTopic>>();
  // a value set before the copy opened, or before a partition was active, goes out when it can
  const settleAll = (): void => {
    for (const following of held.values()) following.settle();
  };
  deps.whenReached(settleAll);
  deps.active.subscribe(settleAll);
  const entries = deps.topics.map((declared) => {
    const field = partitionField(declared.partition);
    const open = (input?: Readonly<Record<string, string>>) => {
      const named = input?.[field];
      const slot = `${declared.name} ${named ?? ""}`;
      const kept = held.get(slot);
      if (kept !== undefined) return kept.topic;
      const resolve = (): Topic<unknown> | undefined => {
        const id = named ?? deps.active.get()[field];
        if (id === undefined) return undefined;
        // SAFETY: the schema declared this topic under this name, which is a key of its presence map
        return deps.at(`${declared.partition}:${id}`)?.[declared.name as keyof PC] as
          | Topic<unknown>
          | undefined;
      };
      const following = followingTopic(resolve, deps);
      held.set(slot, following);
      return following.topic;
    };
    return [declared.name, open];
  });
  // SAFETY: one entry per topic the schema declared, which is what the mapped type lists
  return Object.fromEntries(entries) as Presence<PC>;
}

type Opened<PC extends PresenceMap> = Promise<Mesh<"sqlite", PC>>;

/** `client.files` on the device that holds the copy: today's blobs, under the names files have. */
export const deviceFiles = (opened: Promise<{ readonly blobs: Blobs }>): Files => ({
  put: async (source) =>
    (await (await opened).blobs.put(source)).map((hash) => ({ hash, size: source.byteLength })),
  get: async (ref) => (await opened).blobs.fetch(ref.hash),
  keep: (ref) => void opened.then((mesh) => mesh.blobs.retain(ref.hash)).catch(() => undefined),
  release: (ref) => void opened.then((mesh) => mesh.blobs.release(ref.hash)).catch(() => undefined),
});

const NO_DOCUMENTS =
  "this client opens no document: its schema declares no document column, or it was given no `documents` adapters";

/** `client.documents` on the device that holds the copy: the engine's own handles. */
export function deviceDocuments<PC extends PresenceMap>(opened: Opened<PC>): Documents {
  const refs = new Map<string, DocumentRef<unknown>>();
  const open = async <D>(address: DocumentAddress): Promise<ResultType<OpenDocument<D>, Error>> => {
    const reached = await Result.tryPromise({ try: () => opened, catch: asError });
    if (reached.isErr()) return Result.err(reached.error);
    const { docs } = reached.value;
    if (docs === undefined) return Result.err(new Error(NO_DOCUMENTS));
    // SAFETY: a table, a key and a column as the app names them; the engine refuses what the schema does not declare
    const handle = await docs.open<D>(address as Parameters<typeof docs.open>[0]);
    return handle.map((held) => ({
      value: held.value,
      address,
      status: held.status,
      subscribe: held.subscribe,
      flush: async () => (await held.flush()).map(() => undefined),
      close: async () => (await held.close()).map(() => undefined),
    }));
  };
  return {
    open,
    ref: <D>(address: DocumentAddress) => {
      const slot = JSON.stringify([address.table, address.key, address.column]);
      const kept = refs.get(slot) ?? { address, open: () => open<unknown>(address) };
      refs.set(slot, kept);
      // SAFETY: a ref's document is its column adapter's, whichever D the caller names for it
      return kept as DocumentRef<D>;
    },
  };
}

/** `client.recovery` on the device that holds the copy: empty until it is open, the engine's own after. */
export function deviceRecovery<PC extends PresenceMap>(
  mesh: () => Mesh<"sqlite", PC> | undefined,
  opened: Opened<PC>,
): Recovery {
  const view = async (): Promise<RecoveryView> => (await opened).recovery;
  /** A subscription that begins once the copy is open. */
  const later =
    (attach: (recovery: RecoveryView, listener: () => void) => () => void) =>
    (listener: () => void): (() => void) => {
      let off = (): void => undefined;
      let gone = false;
      void view().then(
        (recovery) => {
          if (!gone) off = attach(recovery, listener);
        },
        () => undefined,
      );
      return () => {
        gone = true;
        off();
      };
    };
  return {
    list: () => mesh()?.recovery.list() ?? NOBODY,
    explain: (event) => mesh()?.recovery.explain(event),
    export: async (event) => (await view()).export(event),
    stranded: async () => (await view()).stranded(),
    run: async () => (await view()).run(),
    belowFloor: () => mesh()?.recovery.belowFloor() ?? NOBODY,
    onBelowFloor: later((recovery, listener) => recovery.onBelowFloor(listener)),
    acceptState: async (device) => (await view()).acceptState(device),
    torn: () => mesh()?.recovery.torn() ?? NOBODY,
    onTorn: later((recovery, listener) => recovery.onTorn(listener)),
    acceptTorn: async (run) => (await view()).acceptTorn(run),
    rebuild: async (options) => (await view()).rebuild(options),
  };
}

/** The files of every client made on this thread and not yet closed. */
const made = new Set<Files>();

/** Records a client's files as made here; answers what forgets them, for when the client closes. */
export function rememberFiles(files: Files): () => void {
  made.add(files);
  return () => void made.delete(files);
}

/**
 * The files of the one client this thread made: what a file reference is fetched through when
 * nothing says which client it came from. `undefined` with no client, or with more than one.
 */
export const soleFiles = (): Files | undefined => {
  const [only, another] = made;
  return another === undefined ? only : undefined;
};
