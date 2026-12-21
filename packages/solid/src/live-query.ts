import type { ReadCoverage } from "@syncmesh/client";
import type { Live, LiveSnapshot } from "@syncmesh/drizzle";
import type { Accessor } from "solid-js";

import { LOCAL_ONLY } from "@syncmesh/client";
import { batch, createComputed, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";

import type { Answered } from "./answered.js";

import { answeredFrom } from "./answered.js";

/** What one delivery changed, keyed by primary key — the snapshot's own diff (book ch. 9). */
export type LiveDiff<T> = Extract<LiveSnapshot<T>, { readonly answered: true }>["diff"];

/**
 * The slice of a bound call this reads. `@syncmesh/procedures`'s `QueryCall` satisfies it structurally
 * and is not imported, so a test can drive a live query with three functions. Read under `~mesh`
 * because that is where a descriptor keeps its adapter surface; a screen holding the same
 * descriptor sees only `then`.
 */
export interface LiveCall<T> {
  readonly "~mesh": {
    /** Identity. The same key keeps one subscription; a changed key re-subscribes. */
    readonly key: string;
    readonly live: () => Live<T>;
    readonly settled: () => Promise<void>;
    /** Calls back when the call, having settled, no longer has; absent on one that settles for good. */
    readonly onUnsettled?: (listener: () => void) => () => void;
    /** Optional: a call carrying neither reads as `local-only`. */
    readonly coverage?: () => ReadCoverage;
    readonly onCoverage?: (listener: () => void) => () => void;
  };
}

export interface QueryOptions {
  /**
   * Defaults to `true`. `false` is **exactly** what a call accessor returning `undefined` is:
   * nothing opened, nothing subscribed, and an open subscription released. Use it for "could ask,
   * should not yet" (a paused poll, a closed panel); return `undefined` from the call accessor for
   * "there is no question" (no id to ask about).
   */
  readonly enabled?: boolean;
  /**
   * The row field `data` is reconciled by, so a delivery that changed one row updates that row's
   * fields in place and every other row keeps its store node — one row re-renders, not the list.
   * Defaults to `"id"`; rows without it are matched by position.
   */
  readonly key?: string;
}

/** TanStack Query's names, minus what a live query makes meaningless (D26). Every field is reactive. */
export interface LiveResult<T> {
  /**
   * The rows as of the last delivery, as a Solid store: reconciled by `key`, so `<For>` keeps a
   * row's DOM across inserts above it and a changed field updates only what reads it. Empty while
   * pending. Our own copies of the rows: writing to them changes nothing in the mesh.
   */
  readonly data: readonly T[];
  /** The live layer's rows keyed by primary key, as delivered (not a store). Empty until answered. */
  readonly state: ReadonlyMap<string, T>;
  /** What the last delivery changed, by key; every map empty until answered. */
  readonly diff: LiveDiff<T>;
  readonly status: "pending" | "error" | "success";
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly isSuccess: boolean;
  /**
   * How far this question has been answered, and the only fact that licenses an empty state:
   * `"none"` (no read yet, `data` carries no information — draw a skeleton), `"local"` (this
   * device answered; empty means *not here yet*), `"settled"` (every source that could fill this
   * scope has answered; empty means empty). Never backwards within one key.
   */
  readonly answered: Answered;
  /** How much of the world has answered, and to which source's checkpoint (book ch. 9). */
  readonly coverage: ReadCoverage;
  readonly error: Error | undefined;
}

const NO_ROWS: never[] = [];
const NONE: ReadonlyMap<string, never> = new Map<string, never>();
const NO_DIFF: LiveDiff<never> = { added: NONE, removed: NONE, changed: NONE };
export { LOCAL_ONLY, NONE, NO_DIFF };

/** No options: run it, reconcile by `id`. */
const NO_OPTIONS = (): QueryOptions | undefined => undefined;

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

/** The descriptor this run asks, or `undefined` for both ways of not asking — one disabled path. */
const askedOf = <T>(
  call: Accessor<LiveCall<T> | undefined>,
  options: Accessor<QueryOptions | undefined>,
): Accessor<Asked<T> | undefined> =>
  createMemo(
    () => (options()?.enabled === false ? undefined : call()?.["~mesh"]),
    undefined,
    // the key is the identity: a descriptor rebuilt with the same question is the same question
    { equals: (a, b) => a?.key === b?.key },
  );

/**
 * A procedure's read as reactive state: one subscription per distinct question, one update per
 * fold batch that changed the rows — from this device, another one over BLE, or the relay.
 *
 * The call is an accessor, and its descriptor's `key` is the identity: reading a signal inside it
 * (a filter, a page id) re-subscribes when, and only when, the question it builds is different.
 * Must run under an owner (a component, `createRoot`): the subscription is released on cleanup.
 *
 * ```tsx
 * const pages = createLiveQuery(() => mesh.api.pages.list({ spaceId: space() }));
 * <Show when={pages.answered !== "none"} fallback={<Skeleton />}>
 *   <For each={pages.data}>{(page) => <Row page={page} />}</For>
 * </Show>
 * ```
 */
export function createLiveQuery<T>(
  call: Accessor<LiveCall<T> | undefined>,
  options: Accessor<QueryOptions | undefined> = NO_OPTIONS,
): LiveResult<T> {
  const asked = askedOf(call, options);
  const key = () => untrack(() => options()?.key) ?? "id";

  // only the rows are a store: `state` and `diff` are the live layer's own maps, handed through
  // as values. A store path set to a plain object *merges into* the object it held, which would
  // write one delivery's diff into the next — or into the shared empty constant.
  const [rows, setRows] = createStore<T[]>([]);
  const [state, setState] = createSignal<ReadonlyMap<string, T>>(NONE);
  const [diff, setDiff] = createSignal<LiveDiff<T>>(NO_DIFF);
  const [status, setStatus] = createSignal<LiveResult<T>["status"]>("pending");
  const [error, setError] = createSignal<Error | undefined>(undefined);
  const [read, setRead] = createSignal(false);
  const [settledFor, setSettledFor] = createSignal<string>();
  const [coverage, setCoverage] = createSignal<ReadCoverage>(LOCAL_ONLY);

  const deliver = (snap: LiveSnapshot<T>): void =>
    batch(() => {
      setStatus(snap.status);
      setError(() => snap.error);
      // copies, so the store's in-place reconcile never writes into the live layer's cached rows;
      // `merge: false` is what matches by key (merge: true diffs by position, so an insert above
      // would rewrite every row below it)
      const delivered: readonly T[] = snap.data;
      const next = delivered.map(copyRow);
      setRows(reconcile(next, { key: key(), merge: false }));
      setState(() => (snap.answered ? snap.state : NONE));
      setDiff(() => (snap.answered ? snap.diff : NO_DIFF));
      setRead(snap.answered);
    });

  createComputed(() => {
    const held = asked();
    // a new question starts again at "none": the old rows are not an answer to it
    batch(() => {
      setRead(false);
      setRows(reconcile(NO_ROWS));
      setState(() => NONE);
      setDiff(() => NO_DIFF);
      setStatus("pending");
      setError(undefined);
      setCoverage(held?.coverage?.() ?? LOCAL_ONLY);
    });
    if (held === undefined) return;

    let live: Live<T>;
    try {
      live = held.live();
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
    const offCoverage = held.onCoverage?.(() => setCoverage(held.coverage?.() ?? LOCAL_ONLY));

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
      offCoverage?.();
      live.release();
    });
  });

  const answered = createMemo(() => {
    const held = asked();
    return answeredFrom(read(), held !== undefined && settledFor() === held.key);
  });

  return {
    get data() {
      return rows;
    },
    get state() {
      return state();
    },
    get diff() {
      return diff();
    },
    get status() {
      return status();
    },
    get isPending() {
      return status() === "pending";
    },
    get isError() {
      return status() === "error";
    },
    get isSuccess() {
      return status() === "success";
    },
    get answered() {
      return answered();
    },
    get coverage() {
      return coverage();
    },
    get error() {
      return error();
    },
  };
}
