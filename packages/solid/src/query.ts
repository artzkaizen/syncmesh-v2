import type { Live, LiveSnapshot } from "@syncmesh/drizzle";
import type { Answered } from "@syncmesh/procedures/device";
import type { Accessor } from "solid-js";

import {
  batch,
  createComputed,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type Signal,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";

/**
 * The slice of a bound call this reads. A read of a client satisfies it structurally, and a test
 * can drive it with three functions.
 */
export interface LiveCall<T> {
  readonly "~mesh": {
    /** Identity. The same key keeps one subscription; a changed key re-subscribes. */
    readonly key: string;
    readonly live: () => Live<T>;
    readonly settled: () => Promise<void>;
    /** Calls back when the call, having settled, no longer has; absent on one that settles for good. */
    readonly onUnsettled?: (listener: () => void) => () => void;
    /** Calls back when the active partition changed, so the call is built again. */
    readonly onActive?: (listener: () => void) => () => void;
  };
}

export interface QueryOptions {
  /**
   * The row field `data` is reconciled by, so a change to one row updates that row's fields in
   * place and every other row keeps its store node. `"id"` when absent; rows without it are
   * matched by position.
   */
  readonly key?: string;
}

/** What `createQuery` returns. Every field is reactive. */
export interface QueryReading<T> {
  /**
   * The rows as last read, as a Solid store: reconciled by key, so `<For>` keeps a row's DOM
   * across inserts above it. Empty until this device's copy has answered. Writing to them changes
   * nothing: they are copies.
   */
  readonly data: readonly T[];
  /** No read has completed yet, or there is no call. */
  readonly isPending: boolean;
  readonly error: Error | undefined;
  /** `"settled"` is the only reading under which an empty list means there is nothing. */
  readonly answered: Answered;
}

const NO_ROWS: never[] = [];

/**
 * A row the store may own. A Drizzle row is a plain object of column values, so a spread is the
 * whole of it; anything else (a scalar from a single-column select) is a value and is kept.
 */
const copyRow = <T>(row: T): T =>
  // SAFETY: spreading a plain row yields an object with the same own keys and values, i.e. a T
  row instanceof Object ? ({ ...row } as T) : row;

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

type Asked<T> = LiveCall<T>["~mesh"];

/** The call as it stands, built again when the active partition changes. */
const follow = <T>(call: Accessor<LiveCall<T> | undefined>): Accessor<Asked<T> | undefined> => {
  const [moved, setMoved]: Signal<number> = createSignal(0);
  const asked = createMemo(
    () => {
      moved();
      return call()?.["~mesh"];
    },
    undefined,
    // the key is the identity: a call built again with the same question is the same question
    { equals: (a, b) => a?.key === b?.key },
  );
  createComputed(() => {
    const off = asked()?.onActive?.(() => setMoved((count) => count + 1));
    if (off !== undefined) onCleanup(off);
  });
  return asked;
};

/**
 * A read, kept live: one subscription per distinct call, updated when the rows change on this
 * device, from any device. Must run under an owner (a component, `createRoot`), whose cleanup
 * lets the subscription go.
 *
 * @param call - Builds the call: `() => api.notes.list(input())`, or `undefined` to ask nothing.
 *
 * @example
 * const notes = createQuery(() => api.notes.list());
 * <Show when={!notes.isPending} fallback={<p>Loading…</p>}>
 *   <For each={notes.data}>{(note) => <Note note={note} />}</For>
 * </Show>
 */
export function createQuery<T>(
  call: Accessor<LiveCall<T> | undefined>,
  options: QueryOptions = {},
): QueryReading<T> {
  const asked = follow(call);
  const key = options.key ?? "id";
  const [rows, setRows] = createStore<T[]>([]);
  const [status, setStatus] = createSignal<LiveSnapshot<T>["status"]>("pending");
  const [error, setError] = createSignal<Error>();
  const [read, setRead] = createSignal(false);
  const [settledFor, setSettledFor] = createSignal<string>();

  const deliver = (snap: LiveSnapshot<T>): void =>
    batch(() => {
      setStatus(snap.status);
      setError(() => snap.error);
      // copies, so the store's in-place reconcile never writes into the live layer's cached rows;
      // `merge: false` is what matches by key (merge: true diffs by position, so an insert above
      // would rewrite every row below it)
      const delivered: readonly T[] = snap.data;
      setRows(reconcile(delivered.map(copyRow), { key, merge: false }));
      setRead(snap.answered);
    });

  createComputed(() => {
    const held = asked();
    // a new question starts again at "none": the old rows are not an answer to it
    batch(() => {
      setRead(false);
      setRows(reconcile(NO_ROWS));
      setStatus("pending");
      setError(undefined);
    });
    if (held === undefined) return;

    let live: Live<T>;
    try {
      live = untrack(held.live);
    } catch (cause) {
      // building the query runs the input schema: a refusal is this question's error, not a throw
      batch(() => {
        setStatus("error");
        setError(asError(cause));
      });
      return;
    }
    // a read that threw is already on the snapshot; without this it is also an unhandled rejection
    live.ready.catch(() => undefined);
    deliver(live.snapshot());
    const offRows = live.subscribe(() => deliver(live.snapshot()));

    let open = true;
    const wait = (): void =>
      void held.settled().then(
        () => {
          if (open) setSettledFor(held.key);
        },
        () => undefined,
      );
    wait();
    // what the server had sent is no longer its last word: `local` until it has answered again
    const offUnsettled = held.onUnsettled?.(() => {
      if (!open) return;
      setSettledFor(undefined);
      wait();
    });
    onCleanup(() => {
      open = false;
      offUnsettled?.();
      offRows();
      live.release();
    });
  });

  const answered = createMemo((): Answered => {
    const held = asked();
    // a device with nothing far to wait for has settled before its own copy has spoken
    if (!read()) return "none";
    return held !== undefined && settledFor() === held.key ? "settled" : "local";
  });

  return {
    get data() {
      return rows;
    },
    get isPending() {
      return status() === "pending";
    },
    get error() {
      return error();
    },
    get answered() {
      return answered();
    },
  };
}
