import type { Logger, Principal } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap } from "@syncmesh/schema";
import type { WindowClient } from "@syncmesh/window";

import { Result } from "@syncmesh/result";
import { servedTables } from "@syncmesh/schema";

import type { ActivePartitions } from "../acting.js";
import type { ApiMesh } from "../api.js";
import type { Acting } from "../binding.js";
import type { LazyApiMesh } from "../deferred.js";
import type { AuthorityLink, MutationDef, ProcedureDef, QueryDef, Router } from "../procedures.js";
import type { ActiveMode, DeviceApi, Read, ReadAnswer, Rehearsal } from "./call-types.js";
import type { ReadError, StoreFailed, WriteError } from "./errors.js";
import type { NamedActor } from "./named-actor.js";
import type { Settling } from "./settling.js";
import type { StatusSource } from "./write.js";

import { parseCall } from "../acting.js";
import { bindMesh } from "../binding.js";
import { outsiderRefusal } from "../caller.js";
import { deferredSubscribe } from "../deferred.js";
import { asError } from "../errors.js";
import { partitionField, partitionKinds } from "../partition-path.js";
import { isDef } from "../procedures.js";
import { createQueryCall } from "../read.js";
import { servedLives } from "../served-live.js";
import { createAsking, createPermission } from "./asking.js";
import { bodyFailed, named, nobodys } from "./errors.js";
import { actingBefore, askedBy, createOpening } from "./named-actor.js";
import { callServer } from "./server-call.js";
import { createWrite } from "./write.js";

export type { ActiveMode, Answered, DeviceApi, Read, ReadAnswer, Rehearsal } from "./call-types.js";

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
  /**
   * Resolves once this copy can be used for a call about one partition. Where it cannot be, it
   * resolves at once with why: a call never waits on a copy that is not going to open by itself.
   */
  readonly usable: (scope: string | undefined) => Promise<ResultType<void, StoreFailed>>;
  /**
   * Resolves once the server has said who this device is and where they work, or cannot be asked.
   * Absent, on a client that asks nobody: there is nothing to wait for.
   */
  readonly answered?: (() => Promise<void>) | undefined;
  /** How far the server has answered for each partition. */
  readonly settling: Settling;
  /** The client's own log: where a body that throws what it never declared is said. */
  readonly log: Pick<Logger, "error">;
  /** Who every call is made as, when that is not this device's own session: `server.as(user)`. */
  readonly named?: NamedActor | undefined;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- every `input` below is a call's own argument on its way to its procedure's schema, which is the parser; `DeviceApi<R>` types each leaf for its caller */

type Leaf = ((input: unknown) => unknown) | { readonly [key: string]: Leaf };

/** The partition a call went to, by its id field: what `write.partition` reads. */
const calledPartition = (def: ProcedureDef, sent: unknown): Readonly<Record<string, string>> => {
  if (def.partition === undefined) return {};
  // SAFETY: `parseCall` settled the partition into its fields before the body ran
  const named = sent as Readonly<Record<string, string>>;
  return Object.fromEntries(
    partitionKinds(def).flatMap((kind) => {
      const id = named[partitionField(kind)];
      return id === undefined ? [] : [[partitionField(kind), id]];
    }),
  );
};

/** Calls a listener when what a call with no id is about, or who is asking, changes. */
const watchAsker =
  (active: Pick<ApiDeps["active"], "subscribe">, lazy: Parameters<typeof deferredSubscribe>[0]) =>
  (listener: () => void): (() => void) => {
    const offActive = active.subscribe(listener);
    const offActing = deferredSubscribe(
      lazy,
      (m) => m.auth.subscribe?.(listener) ?? (() => undefined),
    );
    return () => {
      offActive();
      offActing();
    };
  };

/**
 * Why whoever is signed in may not write where a call is about: their access names no such
 * partition, or ended there. Asked before the body runs, since a body that finds no row there
 * writes none, and there is then nothing a rule could refuse. One whose access says nothing of
 * partitions is held to the rules alone.
 */
const outside = (who: Principal | undefined, partition: string | undefined) =>
  who?.partitions === undefined ? undefined : outsiderRefusal(who, partition);

/**
 * The app's procedures over one device: a read is a descriptor, a write resolves to the write, a
 * `.server()` call to its answer.
 */
export function deviceApi<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(source: ApiMesh<PC> | LazyApiMesh<PC>, router: R, deps: ApiDeps): DeviceApi<R, M> {
  const { lazy, mesh, known, scope, handle, context, reading, write } = bindMesh(source);
  const { settling, usable } = deps;
  const active = (): ActivePartitions => deps.active.get();
  /** Whoever this device acts as; an empty account is how a device says nobody. */
  const acting = () => {
    const principal = deps.named?.principal ?? lazy.current()?.auth.principal();
    return principal === undefined || principal.account === "" ? undefined : principal;
  };
  /** The same, where it is this device's own person: whoever a server names was settled already. */
  const whoActs = () => (deps.named === undefined ? acting() : undefined);
  const open = createOpening(deps.named, usable);
  /** Who one call is made as, once it may be made here at all. */
  const opening = (path: string, def: ProcedureDef, input: unknown) =>
    open(about(path, def, input), input);
  /** The key of one question: the procedure, what was passed, and {@link askedBy}. */
  const key = (path: string, def: ProcedureDef, input: unknown): string =>
    JSON.stringify([path, input ?? null, ...askedBy(acting(), def, input, active())]);
  const onMoved = watchAsker(deps.active, lazy);
  /** A failed call on this device, as the value its result names. */
  const failed = <E extends Error>(
    path: string,
    def: ProcedureDef,
    error: Error,
  ): ResultType<never, E> => {
    // a write with nobody to be written as is told as that, not as a rule's refusal
    const unsigned = acting() === undefined ? nobodys(path, error) : undefined;
    return named(def, unsigned ?? error, bodyFailed(path, deps.log));
  };
  /** The partition one call is about, once its input is settled; none where the input was refused. */
  const about = (
    path: string,
    def: ProcedureDef,
    input: unknown,
    working = active(),
  ): string | undefined =>
    parseCall<never>(path, def, input, working, known())
      .map((call) => scope(def, call.sent))
      .unwrapOr(undefined);

  /** What a read runs over, as whoever it is made as; the device's own session when nobody is named. */
  const readsAs = (who?: Acting) => ({
    lazy,
    handle: (def: ProcedureDef, sent: unknown) => handle(def, sent, who),
    parse: <I>(path: string, def: ProcedureDef, input: unknown) =>
      parseCall<I>(path, def, input, active(), known()),
    running: (def: QueryDef<never, unknown>, parsed: never, sent: unknown) =>
      def.run(reading(def, parsed, handle(def, sent, who), who)),
    settled: () => mesh().settled(),
    served: new Set([...servedTables(lazy.schema), ...servedTables(lazy.schema, "sqlite")]),
    windows: deps.windows === undefined ? undefined : servedLives(deps.windows),
  });
  const reads = readsAs(actingBefore(deps.named));

  const read = (path: string, def: QueryDef<never, unknown>, input: unknown): Read<unknown> => {
    const call = createQueryCall(reads, path, def, input);
    const answer = async (): Promise<ResultType<ReadAnswer<unknown>, ReadError>> => {
      const partition = about(path, def, input);
      const who = await opening(path, def, input);
      if (who.isErr()) return failed(path, def, who.error);
      // asked before the rows are, so what it says is what they were read under
      settling.ask(partition);
      const asked = deps.named ? createQueryCall(readsAs(who.value), path, def, input) : call;
      const rows = await Result.tryPromise({ try: async () => await asked, catch: asError });
      const read = rows.andThen((inner) => inner);
      if (read.isErr()) return failed(path, def, read.error);
      return Result.ok({ data: read.value.data, answered: settling.answered(partition) });
    };
    return {
      "~mesh": {
        key: key(path, def, input),
        live: call["~mesh"].live,
        settled: async () => {
          await lazy.ready;
          await settling.reached(about(path, def, input));
        },
        onUnsettled: (listener) =>
          settling.onUnsettled((scope) => {
            if (scope === about(path, def, input)) listener();
          }),
        onActive: onMoved,
        client: deps.active,
      },
      /* oxlint-disable-next-line unicorn/no-thenable -- a read is awaited to run it, and nothing runs when it is built */
      then: (onFulfilled, onRejected) => answer().then(onFulfilled, onRejected),
    };
  };

  const asking = createAsking({ key, lazy, onMoved });
  const permission = createPermission({ asking, active, known, opening, failed, scope, acting });

  const rehearsal = (path: string, def: MutationDef<never, unknown>, input: unknown): Rehearsal => {
    const run = async (): Promise<ResultType<void, WriteError>> => {
      const call = parseCall<never>(path, def, input, active(), known());
      if (call.isErr()) return failed(path, def, call.error);
      const who = await opening(path, def, input);
      if (who.isErr()) return failed(path, def, who.error);
      const refused = outside(whoActs(), scope(def, call.value.sent));
      if (refused !== undefined) return failed(path, def, refused);
      const rehearsed = await Result.tryPromise({
        try: () => {
          const held = handle(def, call.value.sent, who.value);
          return held.rehearse(async (span) => {
            await def.run(context(def, call.value.parsed, held, span, who.value));
          });
        },
        catch: asError,
      });
      const verdict = rehearsed.andThen((inner) => inner);
      return verdict.isErr() ? failed(path, def, verdict.error) : Result.ok(undefined);
    };
    return asking(path, def, input, run);
  };

  const statement = async (path: string, def: MutationDef<never, unknown>, input: unknown) => {
    const before = active();
    const who = await opening(path, def, input);
    if (who.isErr()) return failed<WriteError>(path, def, who.error);
    // a write is about where its person was working as they made it; one made while this device was
    // still learning where that is waits for it, as it waits for its copy
    if (Object.keys(before).length === 0 && Object.keys(active()).length === 0)
      await deps.answered?.();
    const chosen = Object.keys(before).length === 0 ? active() : before;
    const refused = outside(whoActs(), about(path, def, input, chosen));
    if (refused !== undefined) return failed<WriteError>(path, def, refused);
    const committed = await Result.tryPromise({
      try: () => write(path, def, input, crypto.randomUUID(), who.value, chosen),
      catch: asError,
    });
    const done = committed.andThen((inner) => inner);
    if (done.isErr()) return failed<WriteError>(path, def, done.error);
    return Result.ok(createWrite(deps, done.value, calledPartition(def, done.value.sent)));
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
      else {
        const call = (given: unknown) =>
          callServer(deps.link, path, child, given, { active: active(), known: known() });
        const { performs } = child;
        out[name] =
          performs === undefined
            ? call
            : Object.assign(call, {
                can: (given: unknown) => permission(path, child, performs, given),
              });
      }
    }
    return out;
  };

  // SAFETY: `build` walks the router `DeviceApi<R, M>` maps, leaf for leaf
  return build(router, "") as DeviceApi<R, M>;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns */
