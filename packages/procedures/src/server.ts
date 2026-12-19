import type { Mesh } from "@syncmesh/client";
import type { BunWebSocketHandlers, RelayHost } from "@syncmesh/relay";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createLogger } from "@syncmesh/engine";
import { omitUndefined, panic } from "@syncmesh/result";

import type { Api, Router, ServerHandlers } from "./api.js";
import type { CallerOptions, ProcedureCall } from "./call.js";
import type { Client } from "./client.js";
import type { ContractJsonOptions, OpenApiDocument, OpenApiInfo } from "./contract.js";
import type { Custody, Serving, Upgrading } from "./custody.js";
import type { HandlerOptions } from "./http.js";
import type { IdempotencyStore } from "./idempotency.js";
import type { ClientOptions } from "./options.js";
import type { HttpFace, ProcedureRoute } from "./routes.js";

import { createCaller, rememberAnswers } from "./call.js";
import { createClient } from "./client.js";
import { contractJson, openApi } from "./contract.js";
import { openCustody } from "./custody.js";
import { createHandler, serverCallPath } from "./http.js";
import { memoryIdempotency } from "./idempotency.js";
import { leaves, resolveRoutes } from "./routes.js";
import { serveDocuments } from "./served-face.js";

/**
 * A server is a node with extra duties, not a different world (book ch. 19): it folds events and
 * holds partitions like any device, and on top of that it runs the router's `.authority()`
 * bodies, answers callers who hold no replica, and hosts the watchdogs whose reactions are
 * corrections.
 *
 * **It opens nothing** (D50). The host's own server is the only server: it registers
 * {@link Server.routes} as routes of its own and calls {@link Server.call} from each, and mounts
 * the rooms on a socket route of its own.
 */
export interface ServerOptions<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
> extends Omit<ClientOptions<R, C, PC>, "link"> {
  /** Bodies for the router's `.server()` procedures, in the router's own shape. */
  readonly handlers?: ServerHandlers<R>;
  /**
   * Where the `.http` routes are mounted, which versions are served, and the title of the
   * OpenAPI document: `{ base: "/api", versions: [1, 2], info: { title: "Notes" } }`. Absent, the
   * routes are served at their own paths, in no version.
   */
  readonly http?: HttpFace;
  /**
   * Where devices connect, and under which a `.server()` call reaches this server with no route
   * declared. Default `"/sync"`.
   */
  readonly path?: string;
  /**
   * Serve custody: accept peers over WebSocket and keep what they send ({@link Custody}).
   *
   * With no `handlers` beside it this **is** the relay — the pure-custody configuration, and the
   * reason `startRelay` is no longer an entry of its own. With handlers it is an authority that
   * also happens to be reachable by radio, which is a deployment choice and not a second kind of
   * node.
   */
  readonly custody?: Custody;
  /** Started with the server, stopped with it; each takes the api and returns its teardown. */
  readonly watchdogs?: readonly ((api: Api<R>) => () => void)[];
  /**
   * Who a request to {@link Server.fetch} is from: a `Caller`, a `Response` to send instead (a
   * 401), or `undefined` for nobody. Absent, every request is nobody's. A host with a router of
   * its own does not need this: it passes the caller to {@link Server.call}.
   */
  readonly authenticate?: HandlerOptions["authenticate"];
  /**
   * Where answers are kept by request id, so a retried call is answered and not run twice.
   * Memory when absent, which a restart forgets; `sqlIdempotency(driver)` keeps them in this
   * node's own database.
   */
  readonly idempotency?: IdempotencyStore;
}

/**
 * The server's fetch, in its two shapes.
 *
 * With one argument it is a standard handler: procedures, and a room described on a plain `GET`
 * when custody is inline. With Bun's server as the second, it is the single-port recipe — an
 * upgrade is taken and `undefined` comes back, which is what Bun expects once a socket is its.
 *
 * @example
 * Bun.serve({ port, fetch: (request, bun) => server.fetch(request, bun), websocket: server.websocket });
 */
export interface ServerFetch {
  (request: Request): Promise<Response>;
  (request: Request, upgrading: Upgrading): Promise<Response | undefined>;
}

export type Server<R extends Router, PC extends PresenceMap = Record<string, never>> = Client<
  R,
  PC
> & {
  /** The same surface as a callable: what the server's own code and a watchdog call, as the server. */
  readonly api: Client<R, PC>;
  /** The mesh underneath, for the few facts that are neither a procedure nor `$`-surface. */
  readonly mesh: Client<R, PC>["$mesh"];
  /**
   * Every procedure as a route: its name, method, path, the schemas themselves and its declared
   * errors. A host with a router registers each as a route of its own.
   */
  readonly routes: readonly ProcedureRoute[];
  /**
   * Runs one procedure by name for one caller, and says how it ended: answered, refused, failed
   * or unknown. `httpAnswer` turns the ending into a status and a body.
   */
  readonly call: ProcedureCall;
  /**
   * {@link Server.routes} and {@link Server.call} behind a path match, for a host with no router
   * of its own; see {@link ServerFetch} for the single-port shape.
   */
  readonly fetch: ServerFetch;
  /**
   * The room host, when custody rides this server's port: what a host mounts on a socket route
   * of its own (`gate` before the upgrade, `accept` after it), and the key a device pins is its
   * `peerId`.
   */
  readonly custody?: RelayHost;
  /** Bun's socket callbacks for inline custody — the `websocket` half of the single-port recipe. */
  readonly websocket?: BunWebSocketHandlers;
  /**
   * A Web `Request` in, a `Response` out: every `.http` route, the `.server()` calls devices
   * make under {@link ServerOptions.path}, and the OpenAPI document where `http.info` asks for it.
   */
  readonly handler: (request: Request) => Promise<Response>;
  /** The sync path: where devices connect, and under which `.server()` calls are answered. */
  readonly path: string;
  /**
   * Adapter surface. What {@link Server.handler} answers beside {@link Server.routes}, as
   * addresses a mount registers in the host's own router: the `.server()` calls, and each
   * OpenAPI document. A `*` stands for the rest of the path.
   */
  readonly "~mount": { readonly served: readonly ServedAddress[] };
  /** The OpenAPI 3.1 document for the `.http` routes, as data. */
  readonly openapi: ServerOpenApi;
  /**
   * Joins this node to one of its own rooms, if it has not joined it: for a workspace that came
   * to exist after the server started. Present with custody on the server's own port.
   */
  readonly hold?: (room: string) => Promise<void>;
  /** Where peers dial this node, when it serves custody on a port of its own. */
  readonly serving?: Serving;
  /** Stops cleanly: the watchers, the rooms it serves, then the mesh. */
  readonly close: () => Promise<void>;
  /** @deprecated Use {@link Server.close}. */
  readonly stop: () => Promise<void>;
};

/** One address a server answers that is not a procedure's route. */
export interface ServedAddress {
  readonly method: "GET" | "POST";
  readonly path: string;
}

/** `server.openapi`, as it is asked for now and as the earlier surface asked. */
export interface ServerOpenApi {
  /**
   * The document for one version of the HTTP face. On a server that serves versions and is asked
   * for none, the latest.
   */
  (asked?: { readonly version?: number }): OpenApiDocument;
  /** @deprecated Say the title once, in `http.info`, and ask for a version. */
  (info: OpenApiInfo, options?: ContractJsonOptions): OpenApiDocument;
}

/** What `call` is built from: the server's own mesh, with the bodies, log and trace hook it was given. */
const callerOptions = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ServerOptions<R, C, PC>,
  procedures: R,
  mesh: Mesh<"sqlite", PC>,
): CallerOptions<R, PC> => {
  const built = { procedures, mesh };
  if (options.handlers !== undefined) Object.assign(built, { handlers: options.handlers });
  if (options.log !== undefined) Object.assign(built, { log: options.log });
  if (options.traceparent !== undefined) Object.assign(built, { traceparent: options.traceparent });
  return built;
};

export async function createServer<
  // no procedures and no handlers is the relay: custody alone (book ch. 19)
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
>(options: ServerOptions<R, C, PC>): Promise<Server<R, PC>> {
  const {
    handlers: _handlers,
    watchdogs,
    custody,
    authenticate,
    idempotency,
    http,
    path = "/sync",
    ...clientOptions
  } = options;
  // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
  const procedures = options.procedures ?? ({} as R);
  // refused before anything opens: a face that cannot be served is a mistake in the code
  const resolved = resolveRoutes(procedures, http);
  if (resolved.isErr()) throw resolved.error;
  const { routes, unserved } = resolved.value;

  // the same construction a device makes: a server is a node with extra duties (ch. 19)
  const client = createClient(clientOptions);
  await client.$ready;
  const log = createLogger(options.log);
  for (const name of unserved)
    log.warn(
      "procedure.unserved",
      `${name} is in no version this server serves, and can be deleted`,
      {
        fields: { name },
      },
    );

  const call = rememberAnswers(
    createCaller(callerOptions(options, procedures, client.$mesh)),
    idempotency ?? memoryIdempotency(),
  );
  const names = leaves(procedures).flatMap(([name, def]) =>
    def.kind === "authority" && def.legacy !== true ? [name] : [],
  );
  const documents = serveDocuments(routes, http);
  const handler = createHandler(
    omitUndefined({
      routes,
      call,
      authenticate,
      server: { path, names: new Set(names) },
      documents: documents.served,
    }),
  );

  // annotated, because the member it fills is a readonly list and an inferred one is not
  const served: readonly ServedAddress[] = [
    { method: "POST", path: serverCallPath(path, "*") },
    ...[...documents.served.keys()].map((address) => ({ method: "GET" as const, path: address })),
  ];

  const stops = (watchdogs ?? []).map((start) => start(client));
  // a device reads a receipt signed by this server's key as "the server judged and stored this
  // write"; a room signs for whatever arrived, so it may not sign under the same key
  if (custody?.custody !== undefined && custody.identity?.peerId === client.$mesh.engine.peerId)
    panic(
      "custody.identity is this server's own key and custody.custody signs with it: a room's receipt means a write arrived, the server's means it was accepted, so give the rooms a key of their own",
    );
  const { serving, inline, hold } = await openCustody(custody, options.log, client.$transports);

  // custody first, because an upgrade and a room's GET are the only requests that are not a
  // procedure call, and both are told apart by the request alone
  // SAFETY: the two overloads differ only in whether Bun's server is passed, and `take` answers
  // `undefined` only on the path that took an upgrade, which needs it
  const fetch = ((request: Request, upgrading?: Upgrading) =>
    inline?.take(request, upgrading) ?? handler(request)) as ServerFetch;

  // SAFETY: the two signatures differ in their first argument, told apart by the title only the
  // earlier one carries
  const openapi = ((
    asked: OpenApiInfo | { readonly version?: number } = {},
    described: ContractJsonOptions = {},
  ) =>
    "title" in asked
      ? openApi(contractJson(procedures, described), asked)
      : documents.document(asked.version)) as ServerOpenApi;

  const close = async () => {
    for (const stop of stops) stop();
    await serving?.stop();
    await client.$close();
    await inline?.stop();
  };
  // assigned onto the client rather than spread: the client is a walked tree of callables, and
  // spreading one would copy the leaves off their own group objects
  const built = Object.assign(client, {
    api: client,
    mesh: client.$mesh,
    routes,
    call,
    fetch,
    handler,
    path,
    "~mount": { served },
    openapi,
    close,
    stop: close,
  });
  if (serving !== undefined) Object.assign(built, { serving });
  if (inline !== undefined)
    Object.assign(built, { custody: inline.host, websocket: inline.websocket, hold });
  // SAFETY: every member `Server` names beyond `Client` is assigned right here
  return built as Server<R, PC>;
}
