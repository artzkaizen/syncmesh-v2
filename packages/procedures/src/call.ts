import type { Handle, Mesh } from "@syncmesh/client";
import type { Log } from "@syncmesh/engine";
import type { PresenceMap } from "@syncmesh/schema";

import { childSpan, createLogger, parseTraceparent, timed } from "@syncmesh/engine";
import { Result, createTaggedCatalog, isTaggedError } from "@syncmesh/result";

import type { Acting } from "./binding.js";
import type { Caller } from "./caller.js";
import type { ServerFiles } from "./files/server-files.js";
import type { IdempotencyStore } from "./idempotency.js";
import type { ProcedureDef, Router, ServerHandlers } from "./procedures.js";
import type { CallOutcome } from "./wire.js";

import { parseCall, resolveUser } from "./acting.js";
import { bindMesh } from "./binding.js";
import { callerPrincipal, outsiderRefusal } from "./caller.js";
import { InputInvalid, NoBodyBound, SignedOut, asError, createThrowers } from "./errors.js";
import { NO_FILES } from "./files/serve.js";
import { ended } from "./outcome.js";
import { actionRefusal } from "./performs.js";
import { findProcedure } from "./routes.js";
import { validate } from "./validate.js";
import { failureBody, httpAnswer, parseAnswer } from "./wire.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the door a host calls through: a name picks a leaf whose input shape only its own schema knows, so the input arrives untyped and `validate` is the parse */

/** What rides beside one call: who is asking, and what ties it to the request it serves. */
export interface CallOptions {
  /** Who is calling, as the host established it. Absent, nobody: no account and no role. */
  readonly caller?: Caller;
  /** The call's id. An answer already kept under it is given again, and the body does not run. */
  readonly requestId?: string;
  /** The W3C `traceparent` of the request this call serves, so its log entry joins that trace. */
  readonly traceparent?: string;
}

/**
 * Runs one procedure by its dotted name, for one caller. What a host with a router of its own
 * calls from each route it registered; `server.fetch` is this behind a path match.
 */
export type ProcedureCall = (
  name: string,
  input: unknown,
  options?: CallOptions,
) => Promise<CallOutcome>;

export interface CallerOptions<R extends Router, PC extends PresenceMap> {
  readonly procedures: R;
  /** The node's own mesh, which every call reads and writes through: a client's `$mesh`. */
  readonly mesh: Mesh<"sqlite", PC>;
  /** The bodies of the router's `.server()` procedures, in the router's own shape. */
  readonly handlers?: ServerHandlers<R>;
  /** The files the server keeps, for the bodies that read or add one. */
  readonly files?: ServerFiles;
  /** Where each call is reported: its name, how it ended and how long it took. Absent, `consoleLog`. */
  readonly log?: Log;
  /** The trace of the work in progress, for a call that was handed none of its own. */
  readonly traceparent?: () => string | undefined;
}

const bodyAt = (handlers: object, name: string): ((context: unknown) => unknown) | undefined => {
  let node: unknown = handlers;
  for (const step of name.split(".")) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[step];
  }
  return typeof node === "function" ? (node as (context: unknown) => unknown) : undefined;
};

type ServerDef = Extract<ProcedureDef, { readonly kind: "authority" }>;

/**
 * Builds {@link ProcedureCall} over a server's mesh.
 *
 * A `query` runs once and answers its rows; a `mutation` answers what its body returned once it
 * has committed. Both run **as the caller**: the schema's rules decide what is read and what may
 * be written, and the event the server signs names them. A `.server()` body is handed the caller as
 * `user`, a `db` limited as the caller's own would be, and the whole `database` apart.
 */
export function createCaller<R extends Router, PC extends PresenceMap = Record<string, never>>(
  options: CallerOptions<R, PC>,
): ProcedureCall {
  const { procedures, handlers, mesh } = options;
  const log = createLogger(options.log);
  const bound = bindMesh<PC>({ ...mesh, self: mesh.engine.peerId });

  /** The replica the input names, or the input refused for naming two. */
  const open = (def: ProcedureDef, input: unknown, acting?: Acting): Result<Handle, Error> =>
    Result.try({
      try: () => bound.handle(def, input, acting),
      catch: (cause) =>
        isTaggedError(cause)
          ? asError(cause)
          : new InputInvalid({ message: asError(cause).message }),
    });

  /**
   * The refusal of a caller who does not belong to the partition a call is about, made before its
   * body runs. A `.public()` body runs for anybody, and has no `db` where its caller has no place.
   */
  const refusedOutside = (def: ServerDef, sent: unknown, caller?: Caller) =>
    Result.try({
      try: () => {
        const acting: Acting = (scope) => callerPrincipal(caller, scope);
        const about = bound.scope(def, sent, acting);
        return def.public === true ? undefined : outsiderRefusal(acting(about), about);
      },
      // one input that names two partitions of the earlier grammar
      catch: (cause) => new InputInvalid({ message: asError(cause).message }),
    }).andThen((refused) => (refused === undefined ? Result.ok(undefined) : Result.err(refused)));

  /** What a `.server()` body is handed, or the refusal of a caller it does not answer. */
  const serverFields = (
    name: string,
    def: ServerDef,
    sent: unknown,
    parsed: never,
    given: CallOptions,
  ) => {
    const { caller } = given;
    const acting: Acting = (scope) => callerPrincipal(caller, scope);
    const user = resolveUser(def.acting ?? {}, acting(bound.scope(def, sent, acting)));
    if (user.isErr()) return user;
    if (user.value === undefined && def.public !== true)
      return Result.err(
        new SignedOut({ message: `${name} answers a signed-in user, and nobody is signed in` }),
      );
    // what the server's own code asks for is asked by nobody a rule is about
    if (def.performs !== undefined && caller?.itself !== true) {
      const refused = actionRefusal(def.performs, acting(bound.scope(def, sent, acting)), parsed);
      if (refused !== undefined) return Result.err(refused);
    }
    // the handles resolve lazily: a body that reads no tables never opens one
    return Result.ok({
      input: parsed,
      user: user.value,
      device: mesh.engine.peerId,
      callId: given.requestId ?? crypto.randomUUID(),
      errors: createThrowers(def.errors),
      files: options.files ?? NO_FILES,
      get db() {
        const replica = open(def, sent, acting);
        // thrown inside the body's own run, which turns it back into the call's refusal
        if (replica.isErr()) throw replica.error;
        return bound.context(def, parsed, replica.value, undefined, acting).db;
      },
      get database() {
        return open(def, sent).unwrap().whole;
      },
    });
  };

  /** The same for a gate of the earlier grammar: the caller as the host named it, and `read`. */
  const gateFields = (def: ServerDef, parsed: never, caller?: Caller) => ({
    input: parsed,
    caller,
    errors: createThrowers(def.errors),
    files: options.files ?? NO_FILES,
    get db() {
      return open(def, parsed).unwrap().db;
    },
    get read() {
      return open(def, parsed, (scope) => callerPrincipal(caller, scope)).unwrap().read;
    },
  });

  const decide = async (
    name: string,
    def: ServerDef,
    input: unknown,
    given: CallOptions,
  ): Promise<Result<unknown, Error>> => {
    const { caller } = given;
    const body = handlers === undefined ? undefined : bodyAt(handlers, name);
    if (body === undefined)
      return Result.err(
        new NoBodyBound({
          path: name,
          message: `${name} runs on the server, and this server was given no body for it`,
        }),
      );
    const call = parseCall<never>(name, def, input, caller?.active, caller?.partitions);
    if (call.isErr()) return Result.err(call.error);
    const { sent, parsed } = call.value;
    const outside = refusedOutside(def, sent, caller);
    if (outside.isErr()) return Result.err(outside.error);
    const fields =
      def.legacy === true
        ? Result.ok(gateFields(def, parsed, caller))
        : serverFields(name, def, sent, parsed, given);
    if (fields.isErr()) return Result.err(fields.error);
    const answered = await Result.tryPromise({
      try: async () => body(fields.value),
      catch: asError,
    });
    if (answered.isErr() || def.output === undefined) return answered;
    return validate<unknown>(def.output, answered.value);
  };

  const run = async (
    name: string,
    def: ProcedureDef,
    input: unknown,
    given: CallOptions,
  ): Promise<Result<unknown, Error>> => {
    const { caller } = given;
    if (def.kind === "authority") return decide(name, def, input, given);
    const acting: Acting = (scope) => callerPrincipal(caller, scope);
    if (def.kind === "mutation") {
      const written = await Result.tryPromise({
        try: () => bound.write(name, def, input, given.requestId, acting, caller?.active),
        catch: asError,
      });
      // a caller without the client is answered what the body returned; the earlier grammar
      // answered the event's id beside it
      return written
        .andThen((result) => result)
        .map((result) => (def.legacy === true ? result : result.data));
    }
    const call = parseCall<never>(name, def, input, caller?.active, caller?.partitions);
    if (call.isErr()) return Result.err(call.error);
    const replica = open(def, call.value.sent, acting);
    if (replica.isErr()) return replica;
    return Result.tryPromise({
      // run once and answered: a live query is a fold on the device that holds the log
      try: async () => def.run(bound.reading(def, call.value.parsed, replica.value, acting)),
      catch: asError,
    });
  };

  return async (name, input, given = {}) => {
    const def = findProcedure(procedures, name);
    if (def === undefined) return { outcome: "unknown", name };
    const [answered, duration] = await timed(() => run(name, def, input, given));
    const outcome = ended(answered, def);
    const parent = parseTraceparent(given.traceparent ?? options.traceparent?.());
    const fields = { name, outcome: outcome.outcome, ms: duration.total("milliseconds") };
    if (outcome.outcome === "refused" || outcome.outcome === "failed")
      Object.assign(fields, { code: failureBody(outcome.error).code });
    const detail = { fields };
    if (parent !== undefined) Object.assign(detail, { trace: childSpan(parent) });
    if (outcome.outcome === "failed") {
      log.error("procedure.call", `${name} failed`, { ...detail, cause: outcome.error });
    } else log.info("procedure.call", `${name} ${outcome.outcome}`, detail);
    return outcome;
  };
}

/** A kept answer back as the ending it was, marked by nothing: the caller asked the same question. */
const replayed = (status: number, body: string): CallOutcome => {
  const parsed = parseAnswer(status, body, createTaggedCatalog([]));
  if (parsed.isOk()) return { outcome: "answered", data: parsed.value };
  if (status === 404) return { outcome: "unknown", name: parsed.error.message };
  return { outcome: status >= 500 ? "failed" : "refused", error: parsed.error };
};

/**
 * What one answer is kept under: the request's id, the procedure it called and whoever called.
 * The id is a header its sender chose, so by itself it would answer one caller with what was
 * kept for another.
 */
const keptUnder = (id: string, name: string, options: CallOptions): string =>
  JSON.stringify([id, name, options.caller?.account ?? null]);

/**
 * `call`, answering a request id it has seen from what it kept: the body runs once per id for
 * one caller of one procedure, a duplicate that arrives mid-run waits for the first, and a call
 * that carries no id runs fresh.
 *
 * A replayed refusal comes back as `ForeignTagged` under its original code, because what was
 * kept is the answer as it crossed, not the class that made it.
 */
export function rememberAnswers(call: ProcedureCall, store: IdempotencyStore): ProcedureCall {
  /** Calls in flight by what they are kept under: a duplicate that arrives mid-run waits for the first. */
  const running = new Map<string, Promise<CallOutcome>>();
  return async (name, input, options = {}) => {
    if (options.requestId === undefined) return call(name, input, options);
    const id = keptUnder(options.requestId, name, options);
    const kept = await store.get(id);
    if (kept !== undefined) return replayed(kept.status, kept.body);
    const inflight = running.get(id);
    if (inflight !== undefined) return inflight;
    const settling = call(name, input, options)
      .then(async (outcome) => {
        const answer = httpAnswer(outcome);
        await store.put(id, {
          status: answer.status,
          contentType: "application/json",
          body: JSON.stringify(answer.body),
        });
        return outcome;
      })
      .finally(() => running.delete(id));
    running.set(id, settling);
    return settling;
  };
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
