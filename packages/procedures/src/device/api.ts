import type { Live } from "@syncmesh/drizzle";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap } from "@syncmesh/schema";
import type { WindowClient } from "@syncmesh/window";

import { ForeignTagged, Result } from "@syncmesh/result";
import { servedTables } from "@syncmesh/schema";

import type { ActivePartitions } from "../acting.js";
import type { ApiMesh } from "../api.js";
import type { LazyApiMesh } from "../deferred.js";
import type { NamesPartition } from "../lines.js";
import type {
  AuthorityDef,
  AuthorityLink,
  DeclaredErrors,
  MutationDef,
  ProcedureDef,
  QueryDef,
  Router,
} from "../procedures.js";
import type { CallError, Declared, ReadError, WriteError } from "./errors.js";
import type { StatusSource, Write } from "./write.js";

import { parseCall, partitionField } from "../acting.js";
import { bindMesh } from "../binding.js";
import { deferredSubscribe } from "../deferred.js";
import { ServerUnreachable, asError, createThrowers } from "../errors.js";
import { isDef } from "../procedures.js";
import { createQueryCall } from "../read.js";
import { servedLives } from "../served-live.js";
import { validate } from "../validate.js";
import { named } from "./errors.js";
import { createWrite } from "./write.js";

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

type ServerDef<I, T, E extends DeclaredErrors> = AuthorityDef<I, T, E, never>;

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
        ? (input: Passed<R[K], I, M>) => Promise<ResultType<T, CallError<Declared<E>>>>
        : R[K] extends Router
          ? DeviceApi<R[K], M>
          : never;
};

/** Which partition of each kind this device's person is working in, read and watched. */
export interface ActiveSource {
  readonly get: () => ActivePartitions;
  readonly subscribe: (listener: () => void) => () => void;
}

/** What the procedures are bound to on one device. */
export interface ApiDeps extends StatusSource {
  /** Carries `.server()` calls. Absent, one fails at once with `ServerUnreachable`. */
  readonly link?: AuthorityLink | undefined;
  readonly windows?: WindowClient | undefined;
  readonly active: ActiveSource;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- every `input` below is a call's own argument on its way to its procedure's schema, which is the parser; `DeviceApi<R>` types each leaf for its caller */

type Leaf = ((input: unknown) => unknown) | { readonly [key: string]: Leaf };

/** The partition a call went to, by its id field: what `write.partition` reads. */
const calledPartition = (def: ProcedureDef, sent: unknown): Readonly<Record<string, string>> => {
  if (def.partition === undefined) return {};
  const field = partitionField(def.partition);
  // SAFETY: `parseCall` settled the partition into this field before the body ran
  const id = (sent as Readonly<Record<string, string>>)[field];
  return id === undefined ? {} : { [field]: id };
};

/**
 * The app's procedures over one device: a read is a descriptor, a write resolves to the write, a
 * `.server()` call to its answer.
 */
export function deviceApi<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(source: ApiMesh<PC> | LazyApiMesh<PC>, router: R, deps: ApiDeps): DeviceApi<R, M> {
  const { lazy, mesh, handle, context, reading, write } = bindMesh(source);
  const active = (): ActivePartitions => deps.active.get();
  /**
   * The key of one question: the procedure, what was passed, the partition it will be about, and
   * who is asking with which role, because the rules answer by both.
   */
  const key = (path: string, def: ProcedureDef, input: unknown): string => {
    const chosen = def.partition === undefined ? null : active()[partitionField(def.partition)];
    const acting = lazy.current()?.auth.principal();
    const who = acting === undefined ? null : [acting.account, acting.role ?? null];
    return JSON.stringify([path, input ?? null, chosen ?? null, who]);
  };
  /** Calls `listener` when what a call with no id is about, or who is asking, changes. */
  const onMoved = (listener: () => void): (() => void) => {
    const offActive = deps.active.subscribe(listener);
    const offActing = deferredSubscribe(
      lazy,
      (m) => m.auth.subscribe?.(listener) ?? (() => undefined),
    );
    return () => {
      offActive();
      offActing();
    };
  };
  let settled = false;
  void lazy.ready
    .then(() => mesh().settled())
    .then(
      () => (settled = true),
      () => undefined,
    );

  const reads = {
    lazy,
    handle,
    parse: <I>(path: string, def: ProcedureDef, input: unknown) =>
      parseCall<I>(path, def, input, active()),
    running: (def: QueryDef<never, unknown>, parsed: never, sent: unknown) =>
      def.run(reading(def, parsed, handle(def, sent))),
    settled: () => mesh().settled(),
    served: new Set([...servedTables(lazy.schema), ...servedTables(lazy.schema, "sqlite")]),
    windows: deps.windows === undefined ? undefined : servedLives(deps.windows),
  };

  const read = (path: string, def: QueryDef<never, unknown>, input: unknown): Read<unknown> => {
    const call = createQueryCall(reads, path, def, input);
    const answer = async (): Promise<ResultType<ReadAnswer<unknown>, ReadError>> => {
      const rows = await call;
      if (rows.isErr()) return named(def, rows.error);
      return Result.ok({ data: rows.value.data, answered: settled ? "settled" : "local" });
    };
    return {
      "~mesh": {
        key: key(path, def, input),
        live: call["~mesh"].live,
        settled: call["~mesh"].settled,
        onActive: onMoved,
        client: deps.active,
      },
      /* oxlint-disable-next-line unicorn/no-thenable -- a read is awaited to run it, and nothing runs when it is built */
      then: (onFulfilled, onRejected) => answer().then(onFulfilled, onRejected),
    };
  };

  const rehearsal = (path: string, def: MutationDef<never, unknown>, input: unknown): Rehearsal => {
    const run = async (): Promise<ResultType<void, WriteError>> => {
      const call = parseCall<never>(path, def, input, active());
      if (call.isErr()) return named(def, call.error);
      await lazy.ready;
      const rehearsed = await Result.tryPromise({
        try: () => {
          const open = handle(def, call.value.sent);
          return open.rehearse(async (span) => {
            await def.run(context(def, call.value.parsed, open, span));
          });
        },
        catch: asError,
      });
      const verdict = rehearsed.andThen((inner) => inner);
      return verdict.isErr() ? named(def, verdict.error) : Result.ok(undefined);
    };
    return {
      "~mesh": {
        key: key(path, def, input),
        subscribe: (listener) => {
          const offAccess = deferredSubscribe(lazy, (m) => m.grants.onRegistered(() => listener()));
          const offMoved = onMoved(listener);
          return () => {
            offAccess();
            offMoved();
          };
        },
      },
      /* oxlint-disable-next-line unicorn/no-thenable -- a rehearsal is awaited to ask it, and nothing runs when it is built */
      then: (onFulfilled, onRejected) => run().then(onFulfilled, onRejected),
    };
  };

  const statement = async (path: string, def: MutationDef<never, unknown>, input: unknown) => {
    const chosen = active();
    await lazy.ready;
    const committed = await Result.tryPromise({
      try: () => write(path, def, input, crypto.randomUUID(), undefined, chosen),
      catch: asError,
    });
    const done = committed.andThen((inner) => inner);
    if (done.isErr()) return named<WriteError>(def, done.error);
    return Result.ok(createWrite(deps, done.value, calledPartition(def, done.value.sent)));
  };

  const remote = async (
    path: string,
    def: ServerDef<never, unknown, DeclaredErrors>,
    input: unknown,
  ) => {
    const call = parseCall<never>(path, def, input, active());
    if (call.isErr()) return named<CallError>(def, call.error);
    if (deps.link === undefined)
      return Result.err(
        new ServerUnreachable({
          path,
          message: `${path} runs on the server, and this device has no connection to it`,
        }),
      );
    const answered = await deps.link(path, call.value.parsed, { requestId: crypto.randomUUID() });
    if (answered.isErr()) {
      // a failure the procedure declared comes back under its own tag: the link knows no procedure
      const raise =
        answered.error instanceof ForeignTagged
          ? createThrowers(def.errors)[answered.error.tag]
          : undefined;
      return named<CallError>(def, raise?.({ message: answered.error.message }) ?? answered.error);
    }
    if (def.output === undefined) return answered;
    const parsed = validate<unknown>(def.output, answered.value);
    return parsed.isErr() ? named<CallError>(def, parsed.error) : parsed;
  };

  const build = (node: Router, prefix: string): Leaf => {
    const out: { [key: string]: Leaf } = {};
    for (const [name, child] of Object.entries(node)) {
      const path = prefix === "" ? name : `${prefix}.${name}`;
      if (!isDef(child)) out[name] = build(child, path);
      else if (child.kind === "query") out[name] = (given) => read(path, child, given);
      else if (child.kind === "mutation")
        out[name] = Object.assign((given: unknown) => statement(path, child, given), {
          can: (given: unknown) => rehearsal(path, child, given),
        });
      else out[name] = (given) => remote(path, child, given);
    }
    return out;
  };

  // SAFETY: `build` walks the router `DeviceApi<R, M>` maps, leaf for leaf
  return build(router, "") as DeviceApi<R, M>;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns */
