import type { Live } from "@syncmesh/drizzle";
import type { Result as ResultType } from "@syncmesh/result";

import type { NamesPartition, Performing } from "../lines.js";
import type { AuthorityDef, DeclaredErrors, MutationDef, QueryDef, Router } from "../procedures.js";
import type { CallError, Declared, ReadError, WriteError } from "./errors.js";
import type { Write } from "./write.js";

/** How far a read has been answered: not at all, by this device, or by everything that could. */
export type Answered = "none" | "local" | "settled";

/** What an awaited read gives: the rows, and how far the question was answered. */
export interface ReadAnswer<T> {
  readonly data: readonly T[];
  /** `"local"` until every source has finished a first pass: an empty list then is not proof of none. */
  readonly answered: Answered;
}

/**
 * A read that has not run. Awaiting it runs it once; `useQuery` keeps it live.
 *
 * @example
 * const notes = await api.notes.list();
 * if (notes.isOk()) notes.value.data;
 */
export interface Read<T, E = never> extends PromiseLike<ResultType<ReadAnswer<T>, ReadError<E>>> {
  /** Adapter surface. Not for application code. */
  readonly "~mesh": {
    /** The procedure, its input and the partition it is about: one subscription per distinct key. */
    readonly key: string;
    readonly live: () => Live<T>;
    readonly settled: () => Promise<void>;
    /**
     * Calls `listener` when this read, having settled, no longer has: the connection the server
     * answered over dropped. It reads `local` until `settled` resolves again.
     */
    readonly onUnsettled: (listener: () => void) => () => void;
    /** Calls `listener` when the active partition changes, or who is acting: either changes what the call answers. */
    readonly onActive: (listener: () => void) => () => void;
    /** The same object for every call of one client: a call knows its client. */
    readonly client: object;
  };
}

/**
 * Whether a write would be allowed, not yet asked. Awaiting it runs the rules and the body
 * without writing; `useCan` keeps the answer current.
 */
export interface Rehearsal<E = never> extends PromiseLike<ResultType<void, WriteError<E>>> {
  /** Adapter surface. Not for application code. */
  readonly "~mesh": {
    readonly key: string;
    /** Calls `listener` when the answer may have changed: access arrived, or the active partition moved. */
    readonly subscribe: (listener: () => void) => () => void;
  };
}

/** A procedure whose body lives on the server. */
export type ServerDef<I, T, E extends DeclaredErrors> = AuthorityDef<I, T, E, never>;

/**
 * Where a call that names no partition id gets one: `"ambient"` from `client.active`, or
 * `"explicit"`, which takes none and makes the id required in every call's type.
 */
export type ActiveMode = "ambient" | "explicit";

type Simplify<T> = { readonly [K in keyof T]: T[K] } & {};

/** A call's input with its partition's id required, for a procedure that is in a partition. */
type Named<D, I> =
  D extends NamesPartition<infer F>
    ? [F] extends [never]
      ? I
      : string extends F
        ? I
        : Simplify<Exclude<I, void> & { readonly [K in F]: string }>
    : I;

/** What a caller passes to one procedure under one {@link ActiveMode}. */
type Passed<D, I, M extends ActiveMode> = M extends "explicit" ? Named<D, I> : I;

/** The app's procedures as a device calls them (plan/api-redesign.md, 5.7). */
export type DeviceApi<R extends Router, M extends ActiveMode = "ambient"> = {
  readonly [K in keyof R]: R[K] extends QueryDef<infer I, infer T, infer E extends DeclaredErrors>
    ? (input: Passed<R[K], I, M>) => Read<T, Declared<E>>
    : R[K] extends MutationDef<infer I, infer T, infer E extends DeclaredErrors>
      ? ((input: Passed<R[K], I, M>) => Promise<ResultType<Write<T>, WriteError<Declared<E>>>>) & {
          /** The same write, asked and not made. */
          readonly can: (input: Passed<R[K], I, M>) => Rehearsal<Declared<E>>;
        }
      : R[K] extends ServerDef<infer I, infer T, infer E extends DeclaredErrors>
        ? ((input: Passed<R[K], I, M>) => Promise<ResultType<T, CallError<Declared<E>>>>) &
            (R[K] extends Performing
              ? {
                  /** Whether its action's rule would let this person, from what this device holds. */
                  readonly can: (input: Passed<R[K], I, M>) => Rehearsal<Declared<E>>;
                }
              : unknown)
        : R[K] extends Router
          ? DeviceApi<R[K], M>
          : never;
};
