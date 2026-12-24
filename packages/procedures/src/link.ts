import type { RevivableTagged } from "@syncmesh/result";

import { parseTraceparent } from "@syncmesh/engine";
import { Result, createTaggedCatalog, isTaggedError } from "@syncmesh/result";

import type { AuthorityLink } from "./procedures.js";

import {
  InputInvalid,
  NoActivePartition,
  NotAllowed,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
} from "./errors.js";
import { TRACEPARENT_HEADER, serverCallPath } from "./http.js";
import { REQUEST_ID_HEADER } from "./idempotency.js";
import { parseAnswer } from "./wire.js";

/**
 * The procedures over HTTP, on the caller's end: what carries a call a device cannot run itself
 * to the server that can.
 */

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- this file *is* the wire boundary: an input leaves as a query string or untyped JSON, and the answer is parsed by the procedure's own output schema */

export interface ServerLinkOptions {
  /**
   * The tagged error classes this caller declares: a failure whose code is one of their tags
   * revives into the class, so `matchError` after a network hop reads like `matchError`
   * in-process. Codes outside the catalog arrive as `ForeignTagged`.
   */
  readonly errors?: readonly RevivableTagged[];
  /**
   * Headers on every call — a bearer token. A function is read per call, so a refreshed token
   * is sent without rebuilding the client.
   */
  readonly headers?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);
  /** The `fetch` to send with; the platform's when absent. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * The W3C `traceparent` of the work in progress, sent with each call so the server's side
   * joins the caller's trace. `activeTraceparent` from `@syncmesh/otel` reads OpenTelemetry's.
   */
  readonly traceparent?: () => string | undefined;
}

/** The failures every server answers by tag, revived into their classes on this side. */
const SERVER_ERRORS = [
  InputInvalid,
  NotAllowed,
  SignedOut,
  NoActivePartition,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  StoreFailed,
] satisfies readonly RevivableTagged[];

/**
 * Sends a `.server()` call to syncmesh's own endpoint under the server's sync path, so a device
 * reaches the server with no route declared. With no connection the call fails at once with
 * `ServerUnreachable`; a server that asks for a sign-in answers `SignedOut`.
 *
 * @param url The server's sync path: `"/sync"`, or `"https://app.example/sync"`.
 *
 * @example
 * meshApi(mesh, procedures, { link: serverLink("/sync") });
 */
export const serverLink = (url: string, options: ServerLinkOptions = {}): AuthorityLink => {
  const catalog = createTaggedCatalog([...SERVER_ERRORS, ...(options.errors ?? [])]);
  const send = options.fetch ?? ((target: string, init: RequestInit) => fetch(target, init));
  return async (name, input, call = {}) => {
    const headers = new Headers(
      typeof options.headers === "function" ? options.headers() : options.headers,
    );
    headers.set("content-type", "application/json");
    if (call.requestId !== undefined) headers.set(REQUEST_ID_HEADER, call.requestId);
    const trace = options.traceparent?.();
    if (parseTraceparent(trace) !== undefined && trace !== undefined)
      headers.set(TRACEPARENT_HEADER, trace);
    const init = { method: "POST", headers };
    if (input !== undefined) Object.assign(init, { body: JSON.stringify(input) });
    const response = await Result.tryPromise({
      try: async () => {
        const answered = await send(serverCallPath(url, name), init);
        return { status: answered.status, text: await answered.text() };
      },
      catch: (cause) =>
        new ServerUnreachable({
          path: name,
          message: `${name} runs on the server, which could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    return response
      .andThen(({ status, text }) => parseAnswer(status, text, catalog))
      .mapError((error) =>
        isTaggedError(error) && error._tag === "NeedsAuth"
          ? new SignedOut({ message: `${name} asks for a sign-in: ${error.message}` })
          : error,
      );
  };
};
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
