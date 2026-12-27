/* oxlint-disable anti-slop/no-unknown-parameters -- the tab's end of a `postMessage`: what the device says of a document arrives as `unknown` and is its own `DocMoved` */

import type { AnyAdapter, Pacing } from "@syncmesh/docs";
import type {
  DocumentAddress,
  DocumentRef,
  Documents,
  OpenDocument,
} from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";

import { DEFAULT_PACING } from "@syncmesh/docs";
import { Result } from "@syncmesh/result";
import { durationMs } from "@syncmesh/temporal";
import { bytesEqual } from "@syncmesh/wire";

import type { DocMoved, DocOpened } from "./member-protocol.js";
import type { MeshWire } from "./wire.js";

import { MeshHostGone } from "./protocol.js";
import { askResult } from "./remote-members.js";

export interface RemoteDocsDeps {
  readonly wire: Pick<MeshWire, "ask" | "onMember">;
  /** The adapter a document column was declared with, as this tab holds it. */
  readonly adapterAt: (address: DocumentAddress) => AnyAdapter | undefined;
  readonly pacing?: Pacing | undefined;
  /** On a wire that outlives its host: calls back each time one is reached. */
  readonly onLinked?: ((listener: () => void) => () => void) | undefined;
}

const NO_ADAPTER =
  "this client opens no document there: its schema declares no document column at that address, or it was given no `documents` adapter for it";

/** One document open in this tab: its own replica, and what of it the device has not been sent. */
interface Entry {
  readonly number: number;
  readonly address: DocumentAddress;
  readonly adapter: AnyAdapter;
  readonly doc: unknown;
  refs: number;
  status: DocMoved["status"];
  /** The version last exported; what the next burst is `since`. */
  flushed: Uint8Array;
  /** Bursts exported and not yet taken by the device. */
  readonly stash: Uint8Array[];
  readonly listeners: Set<() => void>;
  stop: () => void;
  timers: { idle?: ReturnType<typeof setTimeout>; max?: ReturnType<typeof setTimeout> };
  /** The sends under way, one after another. */
  sending: Promise<ResultType<void, Error>>;
}

const clearTimers = (entry: Entry): void => {
  clearTimeout(entry.timers.idle);
  clearTimeout(entry.timers.max);
  entry.timers = {};
};

const notify = (entry: Entry): void => {
  for (const listener of Array.from(entry.listeners)) listener();
};

const invalidate = (entry: Entry): void => {
  entry.status = "invalidated";
  entry.stop();
  clearTimers(entry);
  notify(entry);
};

/** Exports what was committed here since the last export, so what the device sends next never rides along. */
const stashLocal = (entry: Entry): void => {
  const version = entry.adapter.version(entry.doc);
  if (bytesEqual(version, entry.flushed)) return;
  const burst = entry.adapter.since(entry.doc, entry.flushed);
  if (burst.isErr()) return invalidate(entry);
  entry.stash.push(burst.value);
  entry.flushed = version;
};

/** What the device has that this replica lacks, applied; and where the document stands. */
const take = (entry: Entry, moved: Pick<DocMoved, "status"> & { update?: Uint8Array }): void => {
  if (entry.status === "invalidated") return;
  if (moved.update !== undefined) {
    stashLocal(entry);
    if (entry.adapter.apply(entry.doc, [moved.update]).isErr()) return invalidate(entry);
    entry.flushed = entry.adapter.version(entry.doc);
  }
  if (moved.status === "invalidated") return invalidate(entry);
  entry.status = moved.status;
  notify(entry);
};

/**
 * `client.documents` in a tab. An editor needs the document on its own thread, so the tab keeps a
 * replica: it starts as the device's, what is committed here is sent to the device after a pause
 * in the typing, and what anybody else wrote arrives from it. The device writes the log.
 */
export function remoteDocuments(deps: RemoteDocsDeps): Documents {
  const { wire } = deps;
  const pacing = deps.pacing ?? DEFAULT_PACING;
  const open = new Map<number, Entry>();
  const bySlot = new Map<string, Promise<ResultType<Entry, Error>>>();
  const refs = new Map<string, DocumentRef<unknown>>();
  let next = 0;

  /** Sends every burst the device has not taken, oldest first; one it did not take is kept. */
  const send = async (entry: Entry): Promise<ResultType<void, Error>> => {
    clearTimers(entry);
    if (entry.status === "invalidated")
      return Result.err(new Error("this document handle was invalidated; open it again"));
    stashLocal(entry);
    while (entry.stash.length > 0) {
      const [update] = entry.stash;
      if (update === undefined) break;
      const body = { kind: "doc", verb: "push", doc: entry.number, update } as const;
      const pushed = await askResult<null>(wire, body);
      if (pushed.isErr()) return Result.err(pushed.error);
      entry.stash.shift();
    }
    return Result.ok(undefined);
  };
  const flush = (entry: Entry): Promise<ResultType<void, Error>> => {
    entry.sending = entry.sending.then(() => send(entry));
    return entry.sending;
  };
  const schedule = (entry: Entry): void => {
    clearTimeout(entry.timers.idle);
    const fire = (): void => void flush(entry);
    entry.timers.idle = setTimeout(fire, durationMs(pacing.idle));
    entry.timers.max ??= setTimeout(fire, durationMs(pacing.max));
  };

  wire.onMember((push) => {
    if (push.member !== "doc") return;
    const entry = open.get(Number(push.key));
    if (entry === undefined) return;
    // SAFETY: the host posts a document push with its own `DocMoved`
    take(entry, push.payload as DocMoved);
  });

  /** Another host holds the copy: the document is opened there, and told what the last one was not. */
  deps.onLinked?.(() => {
    for (const entry of open.values()) {
      const body = {
        kind: "doc",
        verb: "open",
        doc: entry.number,
        address: entry.address,
      } as const;
      void askResult<DocOpened>(wire, body).then((opened) => {
        // that host went away too before it answered: the next one is asked the same
        if (opened.isErr() && opened.error instanceof MeshHostGone) return undefined;
        if (opened.isErr()) return invalidate(entry);
        take(entry, { status: opened.value.status, update: opened.value.snapshot });
        void flush(entry);
      });
    }
  });

  const load = async (address: DocumentAddress): Promise<ResultType<Entry, Error>> => {
    const adapter = deps.adapterAt(address);
    if (adapter === undefined) return Result.err(new Error(NO_ADAPTER));
    const number = (next += 1);
    const opened = await askResult<DocOpened>(wire, {
      kind: "doc",
      verb: "open",
      doc: number,
      address,
    });
    if (opened.isErr()) return Result.err(opened.error);
    const doc: unknown = adapter.create(opened.value.replica);
    const applied = adapter.apply(doc, [opened.value.snapshot]);
    if (applied.isErr()) return Result.err(applied.error);
    const entry: Entry = {
      number,
      address,
      adapter,
      doc,
      refs: 0,
      status: opened.value.status,
      flushed: adapter.version(doc),
      stash: [],
      listeners: new Set(),
      stop: () => undefined,
      timers: {},
      sending: Promise.resolve(Result.ok(undefined)),
    };
    entry.stop = adapter.watchLocal(doc, () => schedule(entry));
    open.set(number, entry);
    return Result.ok(entry);
  };

  const handle = <D>(slot: string, entry: Entry): OpenDocument<D> => {
    let released = false;
    entry.refs += 1;
    return {
      // SAFETY: the entry was created by the adapter the column declares, whose document type is D
      value: entry.doc as D,
      address: entry.address,
      status: () => entry.status,
      subscribe: (listener) => {
        entry.listeners.add(listener);
        return () => void entry.listeners.delete(listener);
      },
      flush: () => flush(entry),
      close: async () => {
        if (released) return Result.ok(undefined);
        released = true;
        const flushed = await flush(entry);
        entry.refs -= 1;
        if (entry.refs > 0) return flushed;
        entry.stop();
        clearTimers(entry);
        open.delete(entry.number);
        bySlot.delete(slot);
        await wire.ask({ kind: "doc", verb: "close", doc: entry.number }).catch(() => undefined);
        return flushed;
      },
    };
  };

  const openAt = async <D>(
    address: DocumentAddress,
  ): Promise<ResultType<OpenDocument<D>, Error>> => {
    const slot = JSON.stringify([address.table, address.key, address.column]);
    const loading = bySlot.get(slot);
    const held = loading === undefined ? undefined : await loading;
    // an invalidated replica is not shared: reopening is what its handle asks for
    if (held?.isOk() === true && held.value.status !== "invalidated")
      return Result.ok(handle<D>(slot, held.value));
    const fresh = load(address);
    bySlot.set(slot, fresh);
    const entry = await fresh;
    if (entry.isErr()) bySlot.delete(slot);
    return entry.map((loaded) => handle<D>(slot, loaded));
  };

  return {
    open: openAt,
    ref: <D>(address: DocumentAddress) => {
      const slot = JSON.stringify([address.table, address.key, address.column]);
      const kept = refs.get(slot) ?? { address, open: () => openAt<unknown>(address) };
      refs.set(slot, kept);
      // SAFETY: a ref's document is its column adapter's, whichever D the caller names for it
      return kept as DocumentRef<D>;
    },
  };
}
