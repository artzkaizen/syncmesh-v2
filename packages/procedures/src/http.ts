import type { RevivableTagged } from "@syncmesh/result";

import { parseTraceparent } from "@syncmesh/engine";
import { Result, createTaggedCatalog } from "@syncmesh/result";

import type { ProcedureCall } from "./call.js";
import type { Caller } from "./caller.js";
import type { AuthorityLink, CallRoute } from "./procedures.js";
import type { ProcedureRoute } from "./routes.js";

import { AuthorityUnreachable, InputInvalid } from "./errors.js";
import { REQUEST_ID_HEADER } from "./idempotency.js";
import { pathParams } from "./routes.js";
import { httpAnswer, parseAnswer } from "./wire.js";

/**
 * The procedures over HTTP, for both ends: a `fetch` handler for a host with no router of its
 * own, and the link a device calls through. Both speak the routes a host with a router serves
 * (D50), so there is one API whoever serves it.
 *
 * - A procedure is served at its `.route()`, or at `POST /<group>/<leaf>` when it declared none.
 * - A `GET` carries its input in the query string; every other method in a JSON body. A `{name}`
 *   segment of the path is a field of the input.
 * - The answer is the JSON the procedure returned. A failure is `{ code, message, ...fields }`
 *   under the status {@link httpAnswer} gives it.
 */

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- this file *is* the wire boundary: an input arrives as a query string or untyped JSON, and the procedure's own schema is the parse that `call` runs */

const TRACEPARENT_HEADER = "traceparent";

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
  ) => Caller | Response | undefined | Promise<Caller | Response | undefined>;
}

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
 * Bun.serve({ fetch: createHandler({ routes: server.routes, call: server.call, authenticate }) });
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

  return async (request) => {
    const url = new URL(request.url);
    const matched = matchers.flatMap(({ route, pattern }) => {
      const found = route.method === request.method ? pattern.exec(url.pathname) : null;
      return found === null ? [] : [{ route, values: found.slice(1) }];
    })[0];
    if (matched === undefined) {
      const answer = httpAnswer({
        outcome: "unknown",
        name: `at ${request.method} ${url.pathname}`,
      });
      return Response.json(answer.body, { status: answer.status });
    }
    const who = await options.authenticate?.(request);
    if (who instanceof Response) return who;

    const sent = await requestInput(request, url);
    if (sent.isErr()) {
      const answer = httpAnswer({ outcome: "refused", error: sent.error });
      return Response.json(answer.body, { status: answer.status });
    }
    const input = routedInput(matched.route.params, matched.values, sent.value);

    const given = {};
    if (who !== undefined) Object.assign(given, { caller: who });
    const requestId = request.headers.get(REQUEST_ID_HEADER);
    if (requestId !== null) Object.assign(given, { requestId });
    const traceparent = request.headers.get(TRACEPARENT_HEADER);
    if (traceparent !== null) Object.assign(given, { traceparent });

    const answer = httpAnswer(await options.call(matched.route.name, input, given));
    return Response.json(answer.body, { status: answer.status });
  };
}

export interface HttpLinkOptions {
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

const isFlat = (value: unknown): value is string | number | boolean | bigint =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean" ||
  typeof value === "bigint";

/** An input as a query string, or the reason it cannot be one. */
const queryString = (path: string, fields: Record<string, unknown>): Result<string, Error> => {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    if (!values.every(isFlat))
      return Result.err(
        new InputInvalid({
          message: `${path} is served over GET, whose input travels in the query string: ${name} is not a string, number or boolean`,
        }),
      );
    for (const item of values) query.append(name, String(item));
  }
  const text = query.toString();
  return Result.ok(text === "" ? "" : `?${text}`);
};

/** One call as the request that carries it: where it goes, and its body when it has one. */
const callRequest = (
  name: string,
  route: CallRoute,
  input: unknown,
): Result<{ readonly target: string; readonly body: string | undefined }, Error> => {
  const fields: Record<string, unknown> =
    typeof input === "object" && input !== null && !Array.isArray(input) ? { ...input } : {};
  let path = route.path;
  for (const param of pathParams(route.path)) {
    const value = fields[param];
    if (!isFlat(value))
      return Result.err(
        new InputInvalid({
          message: `${name} is served at ${route.path}, and the input has no ${param}`,
        }),
      );
    path = path.replace(`{${param}}`, encodeURIComponent(String(value)));
    delete fields[param];
  }
  if (route.method === "GET")
    return queryString(name, fields).map((query) => ({
      target: `${path}${query}`,
      body: undefined,
    }));
  // the fields a path carried are left out of the body: the path is where the server reads them
  const rest = path === route.path ? input : fields;
  return Result.ok({ target: path, body: rest === undefined ? undefined : JSON.stringify(rest) });
};

/**
 * Sends a call to the route its procedure is served at. What a device hands `createClient`'s
 * `link`, and what makes an `authority` procedure reach the server that implements it.
 *
 * A request that never arrived is `AuthorityUnreachable`. A 401 or 403 the host sent before
 * syncmesh ran is `NeedsAuth`: the person has to sign in, which no retry fixes.
 *
 * @example
 * createClient({ schema, procedures, link: httpLink("https://app.example", { headers: () => ({ authorization: `Bearer ${token()}` }) }) });
 */
export const httpLink = (url: string, options: HttpLinkOptions = {}): AuthorityLink => {
  const catalog = createTaggedCatalog(options.errors ?? []);
  const origin = url.replace(/\/$/, "");
  const send = options.fetch ?? ((target: string, init: RequestInit) => fetch(target, init));
  return async (name, input, call = {}) => {
    const route = call.route ?? { method: "POST", path: `/${name.replaceAll(".", "/")}` };
    const request = callRequest(name, route, input);
    if (request.isErr()) return request;
    const headers = new Headers(
      typeof options.headers === "function" ? options.headers() : options.headers,
    );
    if (request.value.body !== undefined) headers.set("content-type", "application/json");
    if (call.requestId !== undefined) headers.set(REQUEST_ID_HEADER, call.requestId);
    const trace = options.traceparent?.();
    // only a well-formed one is sent: the header is read by whatever stands in front of the server
    if (parseTraceparent(trace) !== undefined && trace !== undefined)
      headers.set(TRACEPARENT_HEADER, trace);
    const init = { method: route.method, headers };
    if (request.value.body !== undefined) Object.assign(init, { body: request.value.body });
    const response = await Result.tryPromise({
      try: async () => {
        const answered = await send(`${origin}${request.value.target}`, init);
        return { status: answered.status, text: await answered.text() };
      },
      catch: (cause) =>
        new AuthorityUnreachable({
          path: name,
          message: `${name} could not reach the server: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    return response.andThen(({ status, text }) => parseAnswer(status, text, catalog));
  };
};
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
