import type { Live } from "@syncmesh/drizzle";
import type { Answered } from "@syncmesh/procedures/device";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "octane";

/**
 * The slice of a bound call this hook reads. A read of a client satisfies it structurally, and a
 * test can drive the hook with three functions.
 */
export interface LiveCall<T> {
  readonly "~mesh": {
    /** Identity. Two renders that ask the same question share one subscription; a changed input re-subscribes. */
    readonly key: string;
    readonly live: () => Live<T>;
    readonly settled: () => Promise<void>;
    /**
     * Calls back when the call, having settled, no longer has: `settled` is then waited on again.
     * Absent on a call that settles once and for good.
     */
    readonly onUnsettled?: (listener: () => void) => () => void;
  };
}

/** What `useQuery` returns: the rows, live, and how far the question has been answered. */
export interface QueryReading<T> {
  /** The rows as last read; empty until this device's copy has answered. */
  readonly data: readonly T[];
  /** No read has completed yet, or no call was passed. */
  readonly isPending: boolean;
  readonly error: Error | undefined;
  /**
   * - `"none"`: no read has completed, and `data` says nothing.
   * - `"local"`: this device's copy answered. Empty means *not on this device yet*.
   * - `"settled"`: the server's last word is on this device too. Only here does an empty list mean
   *   there is nothing.
   */
  readonly answered: Answered;
}

const EMPTY: readonly never[] = [];

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

/**
 * How far a question has been answered, decided in one place.
 *
 * `settled` alone is not enough to reach `"settled"`: a device with nothing far to wait for has
 * settled before its own copy has spoken.
 */
const answeredFrom = (read: boolean, settled: boolean): Answered =>
  !read ? "none" : settled ? "settled" : "local";

/**
 * A read as Octane state: one subscription per distinct question, one render per batch of changes
 * that changed the rows, whichever device they came from. With no call nothing is opened and
 * nothing is subscribed.
 *
 * `useSyncExternalStore` over the query's own cached snapshot, so a concurrent render can never
 * tear and a change to an unrelated table costs no render: the snapshot keeps its identity unless
 * the rows changed, and unchanged rows keep theirs inside it.
 */
export function useLiveQuery<T>(call: LiveCall<T> | undefined): QueryReading<T> {
  const asked = call?.["~mesh"];
  const key = asked?.key;
  const current = useRef(asked);
  current.current = asked;

  // building the query runs the input schema: a refusal is this render's error, not a throw
  const opened = useMemo((): Live<T> | Error | undefined => {
    if (key === undefined) return undefined;
    try {
      const live = current.current?.live();
      // a read that threw is already on the snapshot, where this hook reports it; without this
      // the same news is also an unhandled rejection, which is a crash report for a handled error
      live?.ready.catch(() => undefined);
      return live;
    } catch (cause) {
      return asError(cause);
    }
  }, [key]);

  useEffect(() => {
    if (opened instanceof Error || opened === undefined) return;
    return () => opened.release();
  }, [opened]);

  const failed = useMemo(
    () =>
      opened instanceof Error
        ? ({ answered: false, data: EMPTY, status: "error", error: opened } as const)
        : undefined,
    [opened],
  );
  const subscribe = useCallback(
    (notify: () => void) =>
      opened instanceof Error || opened === undefined ? () => undefined : opened.subscribe(notify),
    [opened],
  );
  const read = useCallback(
    () =>
      failed ?? (opened instanceof Error || opened === undefined ? undefined : opened.snapshot()),
    [opened, failed],
  );
  const snap = useSyncExternalStore(subscribe, read, read);

  const [settledFor, setSettledFor] = useState<string>();
  useEffect(() => {
    if (key === undefined) return undefined;
    let open = true;
    const wait = (): void =>
      void current.current?.settled().then(
        () => {
          if (open) setSettledFor(key);
        },
        () => undefined,
      );
    wait();
    // what the server had sent is no longer its last word: `local` until it has answered again
    const off = current.current?.onUnsettled?.(() => {
      if (!open) return;
      setSettledFor(undefined);
      wait();
    });
    return () => {
      open = false;
      off?.();
    };
  }, [key]);

  return useMemo(
    () => ({
      data: snap?.data ?? EMPTY,
      isPending: (snap?.status ?? "pending") === "pending",
      answered: answeredFrom(snap?.answered ?? false, key !== undefined && settledFor === key),
      error: snap?.error,
    }),
    [snap, settledFor, key],
  );
}
