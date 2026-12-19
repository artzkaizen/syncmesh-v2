import type { Handle, Mesh } from "@syncmesh/client";
import type { Log } from "@syncmesh/engine";
import type { PresenceMap } from "@syncmesh/schema";

import { PolicyDenied, childSpan, createLogger, parseTraceparent, timed } from "@syncmesh/engine";
import { Result, TaggedError, createTaggedCatalog, isTaggedError } from "@syncmesh/result";

import type { Acting } from "./binding.js";
import type { Caller } from "./caller.js";
import type { IdempotencyStore } from "./idempotency.js";
import type {
  AuthorityDef,
  AuthorityHandlers,
  DeclaredErrors,
  ProcedureDef,
  Router,
} from "./procedures.js";
import type { CallOutcome } from "./wire.js";

import { bindMesh } from "./binding.js";
import { callerPrincipal } from "./caller.js";
import { InputInvalid, NoBodyBound, asError } from "./errors.js";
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
  /** The router's `.authority()` leaves, mirrored as bodies. */
  readonly handlers?: AuthorityHandlers<R>;
  /** Where each call is reported: its name, how it ended and how long it took. Absent, `consoleLog`. */
  readonly log?: Log;
  /** The trace of the work in progress, for a call that was handed none of its own. */
  readonly traceparent?: () => string | undefined;
}

/** One thrower per declared error name; a thrown one is the procedure's own refusal. */
const createThrowers = (declared: DeclaredErrors = {}) =>
  Object.fromEntries(
    Object.entries(declared).map(([tag, spec]) => [
      tag,
      (over?: { readonly message?: string }) =>
        new (TaggedError(tag))({ message: over?.message ?? spec.message ?? tag }),
    ]),
  );

const bodyAt = (handlers: object, name: string): ((context: unknown) => unknown) | undefined => {
  let node: unknown = handlers;
  for (const step of name.split(".")) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[step];
  }
  return typeof node === "function" ? (node as (context: unknown) => unknown) : undefined;
};

/**
 * A refusal the caller's own rules made, found under Drizzle's wrapper: the capture throws
 * `PolicyDenied` as itself, and Drizzle re-throws it as the `cause` of its own error. One step
 * and one known shape, so somebody else's failure never reads as this caller's refusal.
 */
const policyRefusal = (error: Error): PolicyDenied | undefined => {
  if (error instanceof PolicyDenied) return error;
  return error.cause instanceof PolicyDenied ? error.cause : undefined;
};

/** The tags that are a "no" from any kind of procedure, beside the errors one declares. */
const REFUSALS = new Set(["InputInvalid", "NothingWritten", "InvalidPartitionKey"]);

/** Whether a failure is the procedure saying no, and as which error. */
const refusal = (error: Error, declared: DeclaredErrors | undefined): Error | undefined => {
  const denied = policyRefusal(error);
  if (denied !== undefined) return denied;
  if (!isTaggedError(error)) return undefined;
  const tag = String(error._tag);
  return REFUSALS.has(tag) || (declared !== undefined && tag in declared) ? error : undefined;
};

const ended = (
  answered: Result<unknown, Error>,
  declared: DeclaredErrors | undefined,
): CallOutcome => {
  if (answered.isOk()) return { outcome: "answered", data: answered.value };
  const refused = refusal(answered.error, declared);
  return refused === undefined
    ? { outcome: "failed", error: answered.error }
    : { outcome: "refused", error: refused };
};

/**
 * Builds {@link ProcedureCall} over a server's mesh.
 *
 * A `query` runs once and answers its rows; a `mutation` answers `{ eventId, data }` once it has
 * committed. Both run **as the caller**: the schema's rules decide what is read and what may be
 * written, and the event stays the server's. An `.authority()` body runs under the server's own
 * grant and is handed the caller to judge by.
 */
export function createCaller<R extends Router, PC extends PresenceMap = Record<string, never>>(
  options: CallerOptions<R, PC>,
): ProcedureCall {
  const { procedures, handlers } = options;
  const log = createLogger(options.log);
  const bound = bindMesh<PC>({ ...options.mesh, self: options.mesh.engine.peerId });

  /** The replica the input names, or the input refused for naming two. */
  const open = (input: unknown, acting?: Acting): Result<Handle, Error> =>
    Result.try({
      try: () => bound.handle(input, acting),
      catch: (cause) =>
        isTaggedError(cause)
          ? asError(cause)
          : new InputInvalid({ message: asError(cause).message }),
    });

  const decide = async (
    name: string,
    def: AuthorityDef<never, unknown>,
    input: unknown,
    caller: Caller | undefined,
  ): Promise<Result<unknown, Error>> => {
    const body = handlers === undefined ? undefined : bodyAt(handlers, name);
    if (body === undefined)
      return Result.err(
        new NoBodyBound({
          path: name,
          message: `${name} is decided by the authority, and this server binds no body for it`,
        }),
      );
    const parsed = validate<never>(def.schema, input);
    if (parsed.isErr()) return parsed;
    // the handles resolve lazily: a body that reads no tables never opens one
    const context = {
      input: parsed.value,
      caller,
      errors: createThrowers(def.errors),
      get db() {
        return open(parsed.value).unwrap().db;
      },
      get read() {
        return open(parsed.value, (scope) => callerPrincipal(caller, scope)).unwrap().read;
      },
    };
    const answered = await Result.tryPromise({ try: async () => body(context), catch: asError });
    if (answered.isErr() || def.output === undefined) return answered;
    return validate<unknown>(def.output, answered.value);
  };

  const run = async (
    name: string,
    def: ProcedureDef,
    input: unknown,
    caller: Caller | undefined,
  ): Promise<Result<unknown, Error>> => {
    if (def.kind === "authority") return decide(name, def, input, caller);
    const acting: Acting = (scope) => callerPrincipal(caller, scope);
    if (def.kind === "mutation") {
      const written = await Result.tryPromise({
        try: () => bound.write(name, def, input, undefined, acting),
        catch: asError,
      });
      return written.andThen((result) => result);
    }
    const parsed = validate<never>(def.schema, input);
    if (parsed.isErr()) return parsed;
    const replica = open(input, acting);
    if (replica.isErr()) return replica;
    return Result.tryPromise({
      // run once and answered: a live query is a fold on the device that holds the log
      try: async () => def.run(bound.reading(parsed.value, replica.value, acting)),
      catch: asError,
    });
  };

  return async (name, input, given = {}) => {
    const def = findProcedure(procedures, name);
    if (def === undefined) return { outcome: "unknown", name };
    const [answered, duration] = await timed(() => run(name, def, input, given.caller));
    const outcome = ended(answered, def.kind === "authority" ? def.errors : undefined);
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
 * `call`, answering a request id it has seen from what it kept: the body runs once per id, a
 * duplicate that arrives mid-run waits for the first, and a call that carries no id runs fresh.
 *
 * A replayed refusal comes back as `ForeignTagged` under its original code, because what was
 * kept is the answer as it crossed, not the class that made it.
 */
export function rememberAnswers(call: ProcedureCall, store: IdempotencyStore): ProcedureCall {
  /** Calls in flight by request id: a duplicate that arrives mid-run waits for the first. */
  const running = new Map<string, Promise<CallOutcome>>();
  return async (name, input, options = {}) => {
    const id = options.requestId;
    if (id === undefined) return call(name, input, options);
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
