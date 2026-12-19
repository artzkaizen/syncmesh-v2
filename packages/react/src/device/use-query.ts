import type { Answered, Read, ReadAnswer } from "@syncmesh/procedures/device";
import type { Result } from "@syncmesh/result";

import { useEffect, useMemo, useReducer } from "react";

import { useLiveQuery } from "../use-live-query.js";

/** What `useQuery` returns: the rows, live, and how far the question has been answered. */
export interface QueryReading<T> {
  /** The rows as last read; empty until this device's copy has answered. */
  readonly data: readonly T[];
  /** No read has completed yet, or no call was passed. */
  readonly isPending: boolean;
  readonly error: Error | undefined;
  /** `"settled"` is the only reading under which an empty list means there is nothing. */
  readonly answered: Answered;
}

/** Re-renders when the active partition changes, so the caller builds its call again. */
const useActive = (call: Read<unknown, unknown> | undefined): void => {
  const [, moved] = useReducer((count: number) => count + 1, 0);
  const watch = call?.["~mesh"].onActive;
  useEffect(() => watch?.(moved), [watch]);
};

/**
 * A read, kept live: one subscription per distinct call, re-rendering when the rows change on
 * this device, from any device.
 *
 * @param call - `api.notes.list(input)`, or `undefined` to ask nothing.
 *
 * @example
 * const notes = useQuery(api.notes.list());
 * if (notes.isPending) return <p>Loading…</p>;
 */
export function useQuery<T>(call: Read<T, unknown> | undefined): QueryReading<T> {
  useActive(call);
  const live = useLiveQuery(call);
  const { data, isPending, error, answered } = live;
  return useMemo(() => ({ data, isPending, error, answered }), [data, isPending, error, answered]);
}

/** One call's first answer: what a suspended render waits on, and what it draws once it has it. */
interface First {
  readonly asked: Promise<void>;
  answer?: Result<ReadAnswer<unknown>, unknown>;
}

/** The first answer of each call still mounting, per client. */
const FIRST = new WeakMap<object, Map<string, First>>();

const firstAnswer = (call: Read<unknown, unknown>): First => {
  const { client, key } = call["~mesh"];
  const held = FIRST.get(client) ?? new Map<string, First>();
  FIRST.set(client, held);
  const known = held.get(key);
  if (known !== undefined) return known;
  const first: First = {
    asked: Promise.resolve(call).then((answer) => {
      first.answer = answer;
    }),
  };
  held.set(key, first);
  return first;
};

/**
 * A read, kept live, that suspends until this device's copy has answered.
 *
 * @throws The read's failure, to the nearest error boundary.
 *
 * @example
 * const { data } = useSuspenseQuery(api.notes.list());
 */
export function useSuspenseQuery<T>(call: Read<T, unknown>): {
  readonly data: readonly T[];
  readonly answered: Answered;
} {
  useActive(call);
  const { asked, answer: first } = firstAnswer(call);
  // thrown, which is how a component suspends on every React this package supports
  if (first === undefined) throw asked;
  const live = useLiveQuery(call);
  const { client, key } = call["~mesh"];
  const answered = live.answered !== "none";
  // once the live read has spoken the first answer is spent: a later mount asks again
  useEffect(() => {
    if (answered) FIRST.get(client)?.delete(key);
  }, [answered, client, key]);
  if (live.error !== undefined) throw live.error;
  if (first.isErr()) throw first.error;
  return useMemo(() => {
    if (answered) return { data: live.data, answered: live.answered };
    // SAFETY: `first` is this call's own answer, whose rows are the `T` its procedure returns
    return first.value as ReadAnswer<T>;
  }, [answered, live.data, live.answered, first]);
}
