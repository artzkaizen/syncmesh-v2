import type { Handle } from "@syncmesh/client";
import type { ReadOnlyDb, Runnable } from "@syncmesh/drizzle";
import type { PeerId } from "@syncmesh/kernel";
import type { Action, Output, Partition, RolesOf, StandardSchemaV1 } from "@syncmesh/schema";

import type { Throwers } from "./errors.js";
import type { ServerFiles } from "./files/server-files.js";
import type { Move } from "./moves/ask.js";
import type {
  AuthorityDef,
  DeclaredErrors,
  MutationDef,
  QueryDef,
  QueryMethod,
  WriteMethod,
} from "./procedures.js";

declare const UNSET: unique symbol;

/** A line of the chain that was not written. */
export type Unset = typeof UNSET;

type Simplify<T> = { readonly [K in keyof T]: T[K] } & {};

/** What a schema accepts, which is what a caller passes; its output is what the body reads. */
type Accepted<S> = S extends StandardSchemaV1<infer I, unknown> ? I : never;

/** `organizationId` for the partition `organization`, and for one within it `workspaceId` too. */
type IdField<P> = P extends Partition<infer N, string, infer O> ? `${N | O}Id` : never;

/**
 * Carries, in a procedure's type only, which field of its input names its partition: what lets a
 * client made with `active: "explicit"` require it.
 */
export interface NamesPartition<F extends string> {
  /** Adapter surface. Never set. */
  readonly "~partitionField"?: F;
}

/**
 * What a caller passes: the input, and the partition's id only to reach one that is not active.
 * The ids around it are never needed: a workspace is in one organization, and the device knows which.
 */
export type CallInput<P, A> = [P] extends [undefined]
  ? [A] extends [Unset]
    ? void
    : A
  : [A] extends [Unset]
    ? { readonly [K in IdField<P>]?: string } | void
    : Simplify<A & { readonly [K in IdField<P>]?: string }>;

/** What a body reads: the parsed input, always with the id of the partition the call is about. */
export type BodyInput<P, I> = [P] extends [undefined]
  ? [I] extends [Unset]
    ? void
    : I
  : Simplify<([I] extends [Unset] ? unknown : I) & { readonly [K in IdField<P>]: string }>;

/**
 * Whoever is acting: `{ id, role, …schema.user }`. In a partition with roles there is always
 * one; elsewhere it is `undefined` when nobody is signed in.
 */
export type User<U, P> = [RolesOf<P>] extends [never]
  ? Simplify<{ readonly id: string; readonly role: string | undefined } & U> | undefined
  : Simplify<{ readonly id: string; readonly role: RolesOf<P> } & U>;

/** What a body is handed. */
export interface HandlerFields<I, Db, U, P, E extends DeclaredErrors> {
  /** The parsed input, with the partition's id. */
  readonly input: I;
  /** Drizzle, limited to the call's partition and to what `user` may read. */
  readonly db: Db;
  readonly user: User<U, P>;
  /** This device's id. */
  readonly device: PeerId;
  /**
   * The call's own id, the same when a caller without an answer sends it again: hand it to a
   * payment provider as its idempotency key. A write goes by it in the ledger too.
   */
  readonly callId: string;
  /** One maker per failure the procedure declared: `throw errors.RoomTaken()`. */
  readonly errors: Throwers<E>;
}

/** What the body of a `.server()` procedure is handed: the same, and the whole database apart. */
export interface ServerFields<
  I,
  U,
  P,
  E extends DeclaredErrors,
  Db = Handle["db"],
> extends HandlerFields<I, Db, U, P, E> {
  /** The files the server keeps: to read one a row names, or add another. */
  readonly files: ServerFiles;
  /** The whole database, not limited to the call's partition or to what `user` may read. */
  readonly database: Db;
}

/** The `.http(…)` line: a read is served over `GET`, a write over the methods that change. */
export interface HttpLine<V extends "query" | "mutation"> {
  readonly method: V extends "query" ? QueryMethod : WriteMethod;
  /** After the server's `http.base`. A `{name}` segment fills the input field of that name. */
  readonly path: string;
  /** Not in versions of the HTTP face before this one. */
  readonly since?: number;
  /** Not in versions of the HTTP face after this one. */
  readonly until?: number;
}

type ReadFields<U, P, I, E extends DeclaredErrors, Db> = HandlerFields<
  BodyInput<P, I>,
  ReadOnlyDb<Db>,
  U,
  P,
  E
>;
interface WriteFields<U, P, I, E extends DeclaredErrors, Db> extends HandlerFields<
  BodyInput<P, I>,
  Db,
  U,
  P,
  E
> {
  /** Asks for a row to be moved to another partition of its kind, with everything that `follows` it. */
  readonly move: Move;
}

/** `.handler(fn)`: a read returns its Drizzle query un-run; a write returns what `.output` declared. */
type HandlerEnding<V, U, P, A, I, O, E extends DeclaredErrors, Db> = V extends "query"
  ? <T>(
      body: (fields: ReadFields<U, P, I, E, Db>) => Runnable<T>,
    ) => QueryDef<CallInput<P, A>, T, E> & NamesPartition<IdField<P>>
  : [O] extends [Unset]
    ? <T>(
        body: (fields: WriteFields<U, P, I, E, Db>) => Promise<T> | T,
      ) => MutationDef<CallInput<P, A>, T, E> & NamesPartition<IdField<P>>
    : (
        body: (fields: WriteFields<U, P, I, E, Db>) => Promise<O> | O,
      ) => MutationDef<CallInput<P, A>, O, E> & NamesPartition<IdField<P>>;

/**
 * The lines of a procedure, after `query` or `mutation`. Every line is optional; the chain ends
 * in `.handler(fn)`, whose body runs where the call is made, or in `.server()`, whose body is
 * given to `createServer({ handlers })`.
 *
 * @example
 * add: mutation
 *   .partition(organization)
 *   .input(z.object({ id: z.string(), body: z.string() }))
 *   .output(z.object({ id: z.string() }))
 *   .http({ method: "POST", path: "/organizations/{organizationId}/notes" })
 *   .handler(async ({ db, input, user }) => { … })
 */
export interface ProcedureLines<
  V extends "query" | "mutation",
  U,
  P extends Partition | undefined,
  A,
  I,
  O,
  E extends DeclaredErrors,
  Db = Handle["db"],
> {
  /** Which kind of partition a call is about: the active one unless the caller passes an id. */
  readonly partition: <Q extends Partition>(partition: Q) => Lines<V, U, Q, A, I, O, E, Db>;
  /** What the caller passes beside the partition's id. */
  readonly input: <S extends StandardSchemaV1>(
    schema: S,
  ) => Lines<V, U, P, Accepted<S>, Output<S>, O, E, Db>;
  /** What comes back. Required before `.server()`, where no body is in reach to infer it from. */
  readonly output: <S extends StandardSchemaV1>(
    schema: S,
  ) => Lines<V, U, P, A, I, Output<S>, E, Db>;
  /** Failures the body may raise by name, typed in the caller's result. */
  readonly errors: <const D extends DeclaredErrors>(errors: D) => Lines<V, U, P, A, I, O, D, Db>;
  /** Also reachable over plain HTTP, for a caller without the client, and listed in OpenAPI. */
  readonly http: (route: HttpLine<V>) => Lines<V, U, P, A, I, O, E, Db>;
  /**
   * Answers while its organization's data is coming back from its devices, after the server went
   * back to a backup: for a read that is right on old data, never for a call that charges somebody.
   */
  readonly duringRecovery: (how: "serve") => Lines<V, U, P, A, I, O, E, Db>;
  /** A `.server()` procedure in no partition with roles answers a caller with no user too. */
  readonly public: () => Lines<V, U, P, A, I, O, E, Db>;
  /**
   * The declared action this carries out, whose rule the server judges before the body runs and a
   * device answers `can` from. The call is about the action's partition, so it needs no
   * `.partition(…)` line. Only a `.server()` procedure performs one: nothing else can enforce it.
   *
   * @example
   * export: mutation
   *   .performs(schema.actions.exportReports)
   *   .output(z.object({ url: z.string() }))
   *   .server()
   */
  readonly performs: <Q extends Partition>(
    action: Pick<Action<Q>, "name" | "partition" | "rule">,
  ) => PerformingLines<V, U, Q, A, I, O, E, Db>;
  /** The body, which runs where the call is made. */
  readonly handler: HandlerEnding<V, U, P, A, I, O, E, Db>;
}

/** The lines after `.performs(…)`: the chain ends on the server, and its call answers `can`. */
export interface PerformingLines<
  V extends "query" | "mutation",
  U,
  P extends Partition | undefined,
  A,
  I,
  O,
  E extends DeclaredErrors,
  Db,
> {
  /** What the caller passes beside the partition's id; the action's rule reads it too. */
  readonly input: <S extends StandardSchemaV1>(
    schema: S,
  ) => PerformingLines<V, U, P, Accepted<S>, Output<S>, O, E, Db>;
  readonly output: <S extends StandardSchemaV1>(
    schema: S,
  ) => PerformingLines<V, U, P, A, I, Output<S>, E, Db>;
  readonly errors: <const D extends DeclaredErrors>(
    errors: D,
  ) => PerformingLines<V, U, P, A, I, O, D, Db>;
  readonly http: (route: HttpLine<V>) => PerformingLines<V, U, P, A, I, O, E, Db>;
  /** The body lives on the server, and runs once the action's rule has let the caller through. */
  readonly server: [O] extends [Unset]
    ? never
    : () => ReturnType<ServerEnding<V, U, P, A, I, O, E, Db>["server"]> & Performing;
}

/** Carries, on a procedure, the action it performs. */
export interface Performing {
  readonly performs: Action;
}

/** `.server()`, present once `.output(…)` has said what the server answers. */
interface ServerEnding<
  V extends "query" | "mutation",
  U,
  P,
  A,
  I,
  O,
  E extends DeclaredErrors,
  Db,
> {
  /** The body lives on the server. Offline, the call fails at once, like `fetch`. */
  readonly server: () => AuthorityDef<
    CallInput<P, A>,
    O,
    E,
    ServerFields<BodyInput<P, I>, U, P, E, Db>
  > & { readonly via: V } & NamesPartition<IdField<P>>;
}

export type Lines<
  V extends "query" | "mutation",
  U,
  P extends Partition | undefined,
  A,
  I,
  O,
  E extends DeclaredErrors,
  Db = Handle["db"],
> = ProcedureLines<V, U, P, A, I, O, E, Db> &
  ([O] extends [Unset] ? unknown : ServerEnding<V, U, P, A, I, O, E, Db>);

/**
 * `query` and `mutation`, typed for one schema: a handler's `user` carries what it declared, and
 * its `db` is Drizzle for the dialect the schema's tables are declared in.
 */
export interface ProcedureHeads<U, Db = Handle["db"]> {
  /** A read. */
  readonly query: Lines<"query", U, undefined, Unset, Unset, Unset, Record<never, never>, Db>;
  /** A write. */
  readonly mutation: Lines<"mutation", U, undefined, Unset, Unset, Unset, Record<never, never>, Db>;
}
