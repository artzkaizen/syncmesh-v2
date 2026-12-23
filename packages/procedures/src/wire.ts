import type { Result as ResultType, TaggedCatalog } from "@syncmesh/result";

import { Result, TaggedError, isTaggedError, serializeTagged } from "@syncmesh/result";

import type { AuthorityUnreachable } from "./errors.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof -- this file *is* the wire boundary: an answer is whatever the procedure returned, a body arrives as untyped JSON, and every narrowing here is the parse that restores it */

/**
 * How one call ended, before any transport gives it a status.
 *
 * - `answered`: the procedure ran, and `data` is what it returned.
 * - `refused`: the procedure said no. The input failed its schema, the schema's rules deny it to
 *   this caller, or the body raised an error the procedure declared.
 * - `failed`: something broke that the procedure did not declare.
 * - `unknown`: the router has no procedure of that name.
 */
export type CallOutcome =
  | { readonly outcome: "answered"; readonly data: unknown }
  | { readonly outcome: "refused"; readonly error: Error }
  | { readonly outcome: "failed"; readonly error: Error }
  | { readonly outcome: "unknown"; readonly name: string };

/**
 * The host turned the request away before syncmesh ran: a 401 or a 403 that carries no failure
 * of ours. The person has to sign in again, which a network failure
 * ({@link AuthorityUnreachable}) never means.
 */
export class NeedsAuth extends TaggedError("NeedsAuth")<{
  readonly status: number;
  message: string;
}> {}

/** A failure as its JSON body: the tag as `code`, the message, and the error's own fields. */
export interface FailureBody {
  readonly code: string;
  readonly message: string;
  readonly [field: string]: unknown;
}

/** A status and a JSON body: what any host sends for one ending. */
export interface HttpAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** The code of a failure nobody modelled. Its message never crosses: it goes to the log. */
export const UNHANDLED = "UnhandledException";
const NO_SUCH_PROCEDURE = "NoSuchProcedure";

/** The status a refusal crosses under, by tag; a declared error, like any other refusal, is a 422. */
const REFUSAL_STATUS = new Map([
  ["InputInvalid", 400],
  ["NoActivePartition", 400],
  ["SignedOut", 401],
  ["PolicyDenied", 403],
  ["NotAllowed", 403],
  ["NeedsUpdate", 409],
  ["Recovering", 503],
]);

/** The status a failure crosses under, by tag; anything else is a 500. */
const FAILURE_STATUS = new Map([
  ["AuthorityUnreachable", 503],
  ["ServerUnreachable", 503],
  ["NoBodyBound", 501],
]);

/** The failure as it crosses: `{ code, message, ...fields }`, never a stack. */
export const failureBody = (error: Error): FailureBody => {
  if (!isTaggedError(error)) return { code: UNHANDLED, message: "the call failed" };
  const { _tag, message, ...fields } = serializeTagged(error);
  const code = String(_tag);
  return { ...fields, code, message: typeof message === "string" ? message : code };
};

/**
 * One ending as the status and JSON body to send: 200 with the answer, 400 for an input the
 * schema refused or a call that names no partition, 401 where nobody is signed in, 403 where the
 * schema's rules deny the caller, 422 for an error the procedure declared, 404 for a name the
 * router does not have, and 500 for a failure.
 *
 * @example
 * const answer = httpAnswer(await server.call(route.name, body, { caller }));
 * return Response.json(answer.body, { status: answer.status });
 */
export const httpAnswer = (ended: CallOutcome): HttpAnswer => {
  if (ended.outcome === "answered") return { status: 200, body: ended.data ?? null };
  if (ended.outcome === "unknown")
    return {
      status: 404,
      body: { code: NO_SUCH_PROCEDURE, message: `no procedure ${ended.name}` },
    };
  const body = failureBody(ended.error);
  const status =
    ended.outcome === "refused"
      ? (REFUSAL_STATUS.get(body.code) ?? 422)
      : (FAILURE_STATUS.get(body.code) ?? 500);
  return { status, body };
};

const isFailureBody = (body: unknown): body is FailureBody =>
  typeof body === "object" &&
  body !== null &&
  "code" in body &&
  typeof body.code === "string" &&
  "message" in body &&
  typeof body.message === "string";

const NEEDS_AUTH = new Set([401, 403]);

/**
 * A response back as the call's `Result`: the answer of a 2xx, or the failure revived into the
 * class `catalog` declares for its code. A 401 or 403 with no failure of ours is {@link NeedsAuth}.
 */
export const parseAnswer = (
  status: number,
  text: string,
  catalog: TaggedCatalog,
): ResultType<unknown, Error> => {
  const parsed = Result.try({
    try: (): unknown => (text === "" ? null : JSON.parse(text)),
    catch: () => new Error(`the answer (HTTP ${String(status)}) is not JSON`),
  });
  if (status >= 200 && status < 300) return parsed;
  const body = parsed.unwrapOr(undefined);
  if (isFailureBody(body)) {
    const { code, ...fields } = body;
    return Result.err(catalog.revive({ ...fields, _tag: code }) ?? new Error(body.message));
  }
  if (NEEDS_AUTH.has(status))
    return Result.err(
      new NeedsAuth({ status, message: `the server asks for a sign-in (HTTP ${String(status)})` }),
    );
  return Result.err(new Error(`the call failed (HTTP ${String(status)})`));
};

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof */
