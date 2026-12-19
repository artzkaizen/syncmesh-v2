import type { Handle } from "@syncmesh/client";
import type { Runnable } from "@syncmesh/drizzle";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap } from "@syncmesh/schema";

import { LOCAL_ONLY } from "@syncmesh/client";
import { queryTables } from "@syncmesh/drizzle";
import { Result } from "@syncmesh/result";

import type { ParsedCall } from "./acting.js";
import type { QueryCall, ReadAnswer } from "./api.js";
import type { LazyApiMesh } from "./deferred.js";
import type { QueryDef } from "./procedures.js";
import type { servedLives } from "./served-live.js";

import { deferredLive, deferredRunnable, deferredSubscribe } from "./deferred.js";
import { AuthorityUnreachable, asError } from "./errors.js";
import { failedLive } from "./served-live.js";

/* oxlint-disable anti-slop/no-unknown-parameters -- `input` here is the call's own argument on its way to `validate`, which is the parser: the surface above (`Api<R>`) is typed per procedure, and parsing before the procedure that owns the schema has been chosen would be parsing twice */

/** What a read is built over: the mesh as it may not be there yet, and this api's way of running a query body. */
interface ReadDeps<PC extends PresenceMap> {
  readonly lazy: LazyApiMesh<PC>;
  /** The replica a call's settled input names, opened per call. */
  readonly handle: (def: QueryDef<never, unknown>, sent: unknown) => Handle;
  /** The input with the partition it is about settled, through the procedure's schema. */
  readonly parse: (
    path: string,
    def: QueryDef<never, unknown>,
    input: unknown,
  ) => ResultType<ParsedCall<never>, Error>;
  readonly running: (
    def: QueryDef<never, unknown>,
    parsed: never,
    input: unknown,
  ) => Runnable<unknown>;
  readonly settled: () => Promise<void>;
  /** The `sync: "window"` tables, which the server serves; a read of one goes to it. */
  readonly served: ReadonlySet<string>;
  /** The window channel those reads travel over, when the app configured one. */
  readonly windows: ReturnType<typeof servedLives> | undefined;
}

/** One read descriptor: `then` in front, the adapter surface under `~mesh` ({@link QueryCall}). */
export function createQueryCall<PC extends PresenceMap>(
  { lazy, handle, parse, running, settled, served, windows }: ReadDeps<PC>,
  path: string,
  def: QueryDef<never, unknown>,
  input: unknown,
): QueryCall<unknown> {
  /* thrown, not returned: a live query has no error channel of its own, and the hook has an `error` */
  const asked = () => {
    const call = parse(path, def, input);
    if (call.isErr()) throw call.error;
    return call.value;
  };
  const built = (call: ParsedCall<never>) => running(def, call.parsed, call.sent);
  const runnable = () => built(asked());
  // the real builder the moment there is one: `windowPlan` reads a Drizzle query's own config to
  // decide whether the query can be maintained, and a stand-in has none to read. Only a call
  // made before the mesh exists gets the wrapper, and that one has nothing to maintain from
  const run = () =>
    lazy.current() === undefined ? deferredRunnable(lazy.ready, runnable) : runnable();
  /** Whether the handler's query reads a table the server keeps rather than this device. */
  const isServed = (query: Runnable<unknown>) =>
    served.size > 0 && [...queryTables(query)].some((table) => served.has(table));
  /** The same rows, read a page at a time from the server (D43). */
  const servedLive = (query: Runnable<unknown>) =>
    windows?.live(path, input, query) ??
    failedLive<unknown>(
      new AuthorityUnreachable({
        path,
        message: `${path} reads a sync: "window" table, which the server serves, and no windows were configured`,
      }),
    );
  // one shared object, never a literal: a mesh reached over a port has no coverage yet, and a
  // fresh `{ kind }` per call here is exactly the snapshot loop React refuses
  const coverage = () => lazy.current()?.coverage?.get() ?? LOCAL_ONLY;
  // parsed before anything waits, so a refused input is this Result's Err rather than a throw
  // inside a runner; the coverage is read after the rows land, so it is what they are good to
  const answer = async () => {
    const call = parse(path, def, input);
    if (call.isErr()) return Result.err(call.error);
    return Result.tryPromise({
      try: async (): Promise<ReadAnswer<unknown>> => {
        await lazy.ready;
        const query = running(def, call.value.parsed, call.value.sent);
        if (!isServed(query)) return { data: await query, coverage: coverage() };
        if (windows === undefined)
          return { data: await servedLive(query).ready, coverage: coverage() };
        return { data: await windows.once(path, input, query), coverage: coverage() };
      },
      catch: asError,
    });
  };
  return {
    "~mesh": {
      path,
      key: JSON.stringify([path, input ?? null]),
      run,
      // TEMPORARY, for a bisect: one built query rather than the *way to build* it, which is what
      // turns incremental maintenance off — `createLive` only patches a query it can ask again.
      // Restore the factory (`runnable`) once the assignee stall is attributed.
      live: () =>
        deferredLive(lazy, () => {
          const call = asked();
          const query = built(call);
          return isServed(query) ? servedLive(query) : handle(def, call.sent).live(query);
        }),
      settled: () => lazy.ready.then(settled),
      coverage,
      onCoverage: (listener) =>
        deferredSubscribe(lazy, (m) => m.coverage?.subscribe(listener) ?? (() => undefined)),
    },
    /* oxlint-disable-next-line unicorn/no-thenable -- a read *is* the one thenable surface (book ch. 9): awaiting a descriptor is how application code runs it, and nothing runs at construction */
    then: (onFulfilled, onRejected) => answer().then(onFulfilled, onRejected),
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters */
