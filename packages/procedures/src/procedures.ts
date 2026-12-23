import type { Handle } from "@syncmesh/client";
import type { ReadOnlyDb, Runnable } from "@syncmesh/drizzle";
import type { Principal } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Action, StandardSchemaV1 } from "@syncmesh/schema";

import type { ActingFacts } from "./acting.js";
import type { CallError } from "./api.js";
import type { Caller } from "./caller.js";
import type { ServerFiles } from "./files/server-files.js";
import type { Move } from "./moves/ask.js";

/**
 * The grammar (book ch. 7): kind first, then the terminal. `query` and `mutation` say what a
 * procedure **is**; `.handler(fn)` says the body is right here and runs where your replica is,
 * and `.output(schema).authority()` says there is no body here — the authority decides, and the
 * shared chain is the contract for its answer. The terminal sits exactly where a reader looks
 * for the code, so a bodiless chain answers "where is the body?" in the same breath.
 */

/**
 * What a handler is handed: the parsed input, the tables, and who is calling.
 *
 * **Three things, not a mesh.** The shape this replaced passed the whole `Handle`, and a handler
 * reaching for `mesh.under` or `mesh.rehearse` was reaching past the transaction the binding had
 * already opened for it — a second write path inside the one that was running. What a body needs
 * is what it reads and writes through and the identity it is acting as; everything else on a
 * handle is the framework's business.
 *
 * `db` is the right one for the path it is on without the handler knowing which: the handle's own
 * for a query, and the span's inside a write or a rehearsal, so one body serves all three.
 */
interface BaseContext<I> {
  readonly input: I;
  /** Who this device is acting as; `undefined` before the first session (ch. 14). */
  readonly principal: Principal | undefined;
  /**
   * This device's own author id, for the columns that are correlated on it — `rowSyncState(self, table)`
   * asks *where did my write get to*, and "my" is this.
   */
  readonly self: PeerId;
  /** The call's own id. */
  readonly callId: string;
}

/**
 * What a `mutation` body gets: the app's tables through the capture, so an `insert` here becomes
 * one signed event (ch. 10).
 *
 * `db` is the right one for the path it is on without the handler knowing which — the handle's
 * own, or the span's inside a write or a rehearsal — and every table it *selects* from is
 * already scoped to what this caller may read, on both dialects.
 */
export interface MutationContext<I> extends BaseContext<I> {
  readonly db: Handle["db"];
  /** Asks for a row to be moved to another partition of its kind. */
  readonly move: Move;
}

/**
 * What a `query` body gets: the same `db`, minus every verb that writes.
 *
 * There is no `read` beside it and no unscoped `db` behind it. One noun: `db.select().from(issue)`
 * returns the rows this caller may read, because the source is substituted for the table **as
 * they may read it** before the statement is built. The pair this replaced — a `db` that saw
 * everything and a `read()` the handler had to remember to wrap each table in — was only ever
 * safe on Postgres with `rls: true`, and silently returned the whole replica on every device.
 */
export interface QueryContext<I> extends BaseContext<I> {
  readonly db: ReadOnlyDb<Handle["db"]>;
}

/** The writing shape, under the name it had when both kinds shared one context. */
export type HandlerContext<I> = MutationContext<I>;

/**
 * What every procedure may declare beside its body, whichever builder wrote it down.
 *
 * `E` is the failures the body may raise by name, kept in the type so a caller's result can
 * name them.
 */
interface Declared<E extends DeclaredErrors> {
  /** The input's schema; for a procedure in a partition it also requires that partition's id. */
  readonly schema?: StandardSchemaV1;
  /** What comes back: parsed where the body ran, and described in the OpenAPI document. */
  readonly output?: StandardSchemaV1;
  readonly errors?: E;
  /** The declared partition a call is about, by name; absent for a procedure about none. */
  readonly partition?: string;
  /** The kinds around that partition and itself, outermost first; absent for one within none. */
  readonly partitionPath?: readonly string[];
  /** What a `.server()` body's `user` is settled from; a `.handler` body settles its own. */
  readonly acting?: ActingFacts;
  /** The declared action a `.server()` procedure carries out: its rule is judged before the body. */
  readonly performs?: Action;
  /** `"serve"`: it answers while its organization's data is coming back after a restore. */
  readonly duringRecovery?: "serve";
  /** Where a caller without the client reaches it; absent, it is not reachable over plain HTTP. */
  readonly http?: HttpRoute;
  /**
   * @deprecated The route of a procedure written with {@link RouteMeta}; `http` replaces it.
   */
  readonly route?: RouteMeta;
  /**
   * Written with the `procedure().route()` grammar: served at a route whether it declared one or
   * not, about whichever partition id its input happens to carry, and failing with the earlier
   * error names.
   */
  readonly legacy?: true;
}

export interface QueryDef<I, T, E extends DeclaredErrors = DeclaredErrors> extends Declared<E> {
  readonly kind: "query";
  readonly run: (args: QueryContext<I>) => Runnable<T>;
}

export interface MutationDef<I, T, E extends DeclaredErrors = DeclaredErrors> extends Declared<E> {
  readonly kind: "mutation";
  readonly run: (args: MutationContext<I>) => Promise<T> | T;
}

/** A procedure's `.http(…)` line: the method and path it is also served at, after the server's base. */
export interface HttpRoute {
  readonly method: QueryMethod | WriteMethod;
  /** After the server's `http.base`; a `{name}` segment is a field of the input. */
  readonly path: string;
  /** The first version of the HTTP face it is in; absent, the first the server serves. */
  readonly since?: number;
  /** The last version of the HTTP face it is in; absent, the last the server serves. */
  readonly until?: number;
}

/** HTTP/OpenAPI metadata and nothing else (book ch. 7): the method describes HTTP, never transactions. */
export interface RouteMeta {
  readonly method?: "GET" | "QUERY" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path?: string;
  readonly tags?: readonly string[];
}

/**
 * Methods a query may be served over: reads only — a query never mutates (ledger A).
 * QUERY is the safe-method-with-body (draft-ietf-httpbis-safe-method-w-body) for
 * procedure inputs too large or structured for URL params.
 */
export type QueryMethod = "GET" | "QUERY";
/** Methods a mutation or authority call may be served over. */
export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Routes constrained by what they serve (ledger A): a query chain accepts only
 * QueryRoute, a mutation/authority chain only WriteRoute. A POST on a query or
 * a GET on a mutation is a type error at the chain, not a runtime surprise.
 */
export interface QueryRoute extends Omit<RouteMeta, "method"> {
  readonly method?: QueryMethod;
}
export interface WriteRoute extends Omit<RouteMeta, "method"> {
  readonly method?: WriteMethod;
}

/** The failures a gate declares by name; each crosses the wire as its own tag and revives typed. */
export type DeclaredErrors = Readonly<Record<string, { readonly message?: string }>>;

/**
 * A call that **cannot** run on this device: it needs other tenants' rows, the real clock, or the
 * outside world (D10's test for when a procedure should exist at all). The handler lives on the
 * server and never reaches the app's bundle — only this declaration does: the `.authority()`
 * terminal stands where the body would be, and after it no `.handler` exists to call (book ch. 7).
 */
export interface AuthorityDef<
  I,
  T,
  E extends DeclaredErrors = DeclaredErrors,
  Fields = AuthorityContext<I>,
> extends Declared<E> {
  readonly kind: "authority";
  /** Which grammar declared it — a read-shaped gate or the write gate; OpenAPI reads this. */
  readonly via: "query" | "mutation";
  /** `.public()`: a caller with no user is not refused before the body runs. */
  readonly public?: true;
  /** Phantom, all three: the shapes exist for inference, and none is ever called. */
  readonly accepts?: (value: I) => void;
  readonly yields?: (value: never) => T;
  readonly handles?: (fields: Fields) => void;
}

/**
 * Sends one authority call and returns what came back — an HTTP client, a queue, a test double.
 *
 * The input arrives already validated against the procedure's schema; what it is beyond that is
 * the contract's business and not this transport's, which is why it crosses as an opaque value.
 */
/* oxlint-disable anti-slop/no-unknown-parameters -- the serialisation boundary: the schema has already run, and a link that named the shape could carry only one procedure */
export type AuthorityLink = (
  path: string,
  input: unknown,
  call?: AuthorityCall,
) => Promise<ResultType<unknown, CallError>>;
/* oxlint-enable anti-slop/no-unknown-parameters */

/** What rides beside one call. */
export interface AuthorityCall {
  /** The call's id, so a retry after a timeout is answered rather than re-run. */
  readonly requestId?: string;
  /** Where the procedure is served. Absent, `POST /<group>/<leaf>`. */
  readonly route?: CallRoute;
}

/** The method and path one procedure is served at; `{name}` in the path is a field of the input. */
export interface CallRoute {
  readonly method: NonNullable<RouteMeta["method"]>;
  readonly path: string;
}

export type ProcedureDef =
  | QueryDef<never, unknown>
  | MutationDef<never, unknown>
  | AuthorityDef<never, unknown, DeclaredErrors, never>;
export interface Router {
  readonly [key: string]: ProcedureDef | Router;
}

/** What a gate's body receives: the parsed input, who is asking, the tables, its declared errors. */
export interface AuthorityContext<I> {
  readonly input: I;
  /**
   * Who is asking, as the host established it; `undefined` when nobody was named. The body is
   * the only place that knows what this caller may ask of the authority.
   */
  readonly caller: Caller | undefined;
  /** The server's own tables: a gate is the authority's decision, written under its own grant. */
  readonly db: Handle["db"];
  /** A table as the caller may read it, on the server's own replica. */
  readonly read: Handle["read"];
  /** The files the server keeps. */
  readonly files: ServerFiles;
  /** One thrower per declared error name; the thrown tag crosses the wire and revives typed. */
  readonly errors: Readonly<Record<string, (over?: { readonly message?: string }) => Error>>;
}

/** A procedure whose body lives on the server, whatever it takes and answers. */
type ServerDef = AuthorityDef<never, unknown, DeclaredErrors, never>;

/**
 * The bodies of a router's `.server()` procedures, in the router's own shape: what
 * `createServer({ handlers })` takes. A missing body, an extra one or a drifted signature is a
 * compile error at the object literal.
 *
 * @example
 * const handlers = {
 *   rooms: { reserve: async ({ input, db, user }) => ({ roomId: await reserve(db, user, input) }) },
 * } satisfies ServerHandlers<typeof procedures>;
 */
export type ServerHandlers<R extends Router> = {
  readonly [
    K in keyof R as R[K] extends ServerDef
      ? K
      : R[K] extends Router
        ? [keyof ServerHandlers<R[K]>] extends [never]
          ? never
          : K
        : never
  ]: R[K] extends AuthorityDef<never, infer T, DeclaredErrors, infer Fields>
    ? (fields: Fields) => Promise<T> | T
    : R[K] extends Router
      ? ServerHandlers<R[K]>
      : never;
};

/** @deprecated Use {@link ServerHandlers}. */
export type AuthorityHandlers<R extends Router> = ServerHandlers<R>;

/** Whether a call answers `can`: every write does, and a `.server()` one that performs an action. */
export const answersCan = (def: ProcedureDef): boolean =>
  def.kind === "mutation" || def.performs !== undefined;

/** A leaf, as opposed to a group: the three kinds the grammar can end in. */
export const isDef = (node: ProcedureDef | Router): node is ProcedureDef =>
  "kind" in node &&
  (node.kind === "query" || node.kind === "mutation" || node.kind === "authority");
