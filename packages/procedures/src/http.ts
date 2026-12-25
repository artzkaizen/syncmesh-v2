import { Result } from "@syncmesh/result";

import type { ProcedureCall } from "./call.js";
import type { Caller } from "./caller.js";
import type { ProcedureRoute } from "./routes.js";

import { InputInvalid } from "./errors.js";
import { REQUEST_ID_HEADER } from "./idempotency.js";
import { httpAnswer, type CallOutcome } from "./wire.js";

/**
 * The procedures over HTTP, on the server's end: a handler for a host with no router of its own.
 * It speaks the routes a host with a router serves (D50), so there is one API whoever serves it.
 *
 * - A procedure is served at its `.http` line, and one without the line is not served.
 * - A `GET` carries its input in the query string; every other method in a JSON body. A `{name}`
 *   segment of the path is a field of the input.
 * - The answer is the JSON the procedure returned. A failure is `{ code, message, ...fields }`
 *   under the status {@link httpAnswer} gives it.
 */

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- this file *is* the wire boundary: an input arrives as a query string or untyped JSON, and the procedure's own schema is the parse that `call` runs */

export const TRACEPARENT_HEADER = "traceparent";

export interface HandlerOptions {
  /** `server.routes`: what this handler matches a request against. */
  readonly routes: readonly ProcedureRoute[];
  /** `server.call`: what runs the procedure a request matched. */
  readonly call: ProcedureCall;
  /**
   * Who a request is from. A {@link Caller} is who the call runs as, a `Response` is sent as it
   * is (a 401), and `undefined` is nobody. Absent, every request is nobody's.
   */
  readonly authenticate?: (
    request: Request,
    /** The call's input as it will be parsed: the request's own, with its path's fields over it. */
    input?: unknown,
  ) => Caller | Response | undefined | Promise<Caller | Response | undefined>;
  /**
   * The `.server()` procedures a device reaches over syncmesh's own endpoint, with no route
   * declared: `POST <path>/call/<name>`, the input as the JSON body. Absent, there is none.
   */
  readonly server?: ServerCalls;
  /** JSON documents answered on a `GET` of their path: the OpenAPI document, once per version. */
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- a document is whatever JSON its maker builds
  readonly documents?: ReadonlyMap<string, () => unknown>;
}

/** Where `.server()` calls are answered, and which procedures answer there. */
export interface ServerCalls {
  /** The sync path: `"/sync"`. */
  readonly path: string;
  /** The dotted names of the procedures whose body lives on the server. */
  readonly names: ReadonlySet<string>;
}

/** What follows the sync path in the address of a `.server()` call. */
const CALLS = "/call/";

/** The address of one `.server()` call under a sync path. */
export const serverCallPath = (path: string, name: string): string =>
  `${path.replace(/\/+$/, "")}${CALLS}${name === "*" ? name : encodeURIComponent(name)}`;

const escaped = (literal: string): string => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A route's path as the pattern that matches it, one capture per `{name}` segment. */
const pathPattern = (path: string): RegExp =>
  new RegExp(
    `^${path
      .split(/(\{[^{}/]+\})/)
      .map((part) => (part.startsWith("{") ? "([^/]+)" : escaped(part)))
      .join("")}/?$`,
  );

/** The query string as an input: one value per name, and a list where a name repeats. */
const queryInput = (query: URLSearchParams): Record<string, string | string[]> | undefined => {
  const names = [...new Set(query.keys())];
  if (names.length === 0) return undefined;
  return Object.fromEntries(
    names.map((name) => {
      const values = query.getAll(name);
      return [name, values.length === 1 ? (values[0] ?? "") : values];
    }),
  );
};

/**
 * The call's input: what the request sent, with the fields its path carried put over it. The
 * path wins over the body: a host that guards `/issues/{id}` guards the id that is used.
 */
const routedInput = (params: readonly string[], values: readonly string[], sent: unknown) => {
  if (params.length === 0) return sent;
  const input: Record<string, unknown> = {};
  if (typeof sent === "object" && sent !== null) Object.assign(input, sent);
  params.forEach((name, at) => {
    input[name] = decodeURIComponent(values[at] ?? "");
  });
  return input;
};

/**
 * A `fetch` handler over `routes` and `call`, for a host with no router of its own. A host that
 * has one registers each route itself and calls `call` from it; this is those two behind a
 * path match and nothing else.
 *
 * @example
 * const handler = createHandler({ routes: server.routes, call: server.call, authenticate });
 * const response = await handler(request);
 */
export function createHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  const matchers = options.routes.map((route) => ({ route, pattern: pathPattern(route.path) }));

  /** The request's input: the query string of a `GET`, the JSON body of anything else. */
  const requestInput = async (request: Request, url: URL): Promise<Result<unknown, Error>> => {
    if (request.method === "GET") return Result.ok(queryInput(url.searchParams));
    const text = await request.text();
    if (text === "") return Result.ok(undefined);
    return Result.try({
      try: (): unknown => JSON.parse(text),
      catch: () => new InputInvalid({ message: "the request body is not JSON" }),
    });
  };

  /** Who is asking and what rides beside the call, or the response the host sends instead. */
  const beside = async (request: Request, input: unknown) => {
    const who = await options.authenticate?.(request, input);
    if (who instanceof Response) return who;
    const given = {};
    if (who !== undefined) Object.assign(given, { caller: who });
    const requestId = request.headers.get(REQUEST_ID_HEADER);
    if (requestId !== null) Object.assign(given, { requestId });
    const traceparent = request.headers.get(TRACEPARENT_HEADER);
    if (traceparent !== null) Object.assign(given, { traceparent });
    return given;
  };

  const answer = (ended: CallOutcome): Response => {
    const sent = httpAnswer(ended);
    return Response.json(sent.body, { status: sent.status });
  };

  /** One call, once the request has said which procedure and where its path's fields are. */
  const called = async (
    request: Request,
    url: URL,
    name: string,
    fill: (sent: unknown) => unknown,
  ) => {
    const sent = await requestInput(request, url);
    // one input, read once: who is calling is asked about the same fields the call will run on
    const input = sent.isOk() ? fill(sent.value) : undefined;
    const given = await beside(request, input);
    if (given instanceof Response) return given;
    if (sent.isErr()) return answer({ outcome: "refused", error: sent.error });
    return answer(await options.call(name, input, given));
  };

  /** The name of the `.server()` procedure a request calls on syncmesh's own endpoint, if it is one. */
  const serverCall = (request: Request, url: URL): string | undefined => {
    const prefix =
      options.server === undefined ? undefined : serverCallPath(options.server.path, "");
    if (prefix === undefined || request.method !== "POST" || !url.pathname.startsWith(prefix))
      return undefined;
    return decodeURIComponent(url.pathname.slice(prefix.length));
  };

  return async (request) => {
    const url = new URL(request.url);
    const name = serverCall(request, url);
    if (name !== undefined) {
      // only a body that lives on the server is reached here: a device runs every other one itself
      if (options.server?.names.has(name) !== true) return answer({ outcome: "unknown", name });
      return called(request, url, name, (sent) => sent);
    }
    const document = request.method === "GET" ? options.documents?.get(url.pathname) : undefined;
    if (document !== undefined) return Response.json(document());
    const matched = matchers.flatMap(({ route, pattern }) => {
      const found = route.method === request.method ? pattern.exec(url.pathname) : null;
      return found === null ? [] : [{ route, values: found.slice(1) }];
    })[0];
    if (matched === undefined)
      return answer({ outcome: "unknown", name: `at ${request.method} ${url.pathname}` });
    return called(request, url, matched.route.name, (sent) =>
      routedInput(matched.route.params, matched.values, sent),
    );
  };
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
