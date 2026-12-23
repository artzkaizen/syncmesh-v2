import type { Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { BunWebSocketHandlers, RelayHost } from "@syncmesh/relay";
import type { ColumnsMap, PresenceMap, StandardSchemaV1, UserFields } from "@syncmesh/schema";
import type { Identity } from "@syncmesh/wire";

import { createLogger } from "@syncmesh/engine";
import { omitUndefined, panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Api, Router, ServerHandlers } from "./api.js";
import type { AccessOptions, Auth, ServerAccess } from "./auth.js";
import type { CallerOptions, ProcedureCall } from "./call.js";
import type { Client } from "./client.js";
import type { ContractJsonOptions, OpenApiDocument, OpenApiInfo } from "./contract.js";
import type { Custody, Serving, Upgrading } from "./custody.js";
import type { ServerFiles, ServerFilesOptions } from "./files/server-files.js";
import type { HandlerOptions } from "./http.js";
import type { IdempotencyStore } from "./idempotency.js";
import type { Mounted } from "./mount.js";
import type { OperatedLends } from "./operations/lends.js";
import type { ClientOptions } from "./options.js";
import type { HttpFace, ProcedureRoute } from "./routes.js";
import type { ServerAuth } from "./server-auth.js";

import { noteRemoteAddress } from "./auth.js";
import { createCaller, rememberAnswers } from "./call.js";
import { createClient } from "./client.js";
import { openCustody } from "./custody.js";
import { filesPath } from "./files/address.js";
import { serveFiles } from "./files/serve.js";
import { createHandler } from "./http.js";
import { keyed } from "./keyed.js";
import { mounted } from "./mount.js";
import { keptAnswers, oneCopyRooms, withRoomOptions, withoutOwnLinks } from "./one-copy.js";
import { lends } from "./operations/lends.js";
import { openRequestDoor } from "./origin.js";
import { announceAuth, openServerAuth } from "./server-auth.js";
import { resolveFace } from "./server-face.js";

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
  F = unknown,
> extends Omit<ClientOptions<R, C, PC>, "link" | "auth"> {
  /** Bodies for the router's `.server()` procedures, in the router's own shape. */
  readonly handlers?: ServerHandlers<R>;
  /**
   * Who a request is from and what they belong to: an adapter for the app's auth library, the
   * two callbacks `{ user, memberships }`, or `devAuth()`. From it the server settles who calls
   * a route, who may open the connection, what each device may sync and when that is withdrawn,
   * and it signs with a key it finds itself (see {@link ServerOptions.secret}).
   */
  readonly auth?: Auth<F>;
  /** How long a device's signed access lasts: `{ lifetime }`, seven days when absent. */
  readonly access?: AccessOptions;
  /**
   * The server's signing key, 32 bytes as hex, when it should not come from `SYNCMESH_SECRET`.
   * With neither, a development server makes one and keeps it in its database, and a production
   * server refuses to start. Read only on a server given `auth` and no `identity`.
   */
  readonly secret?: string;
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
   * node's own database. A server whose database is its only store (`storage.oneCopy`) keeps
   * them there when told nothing.
   */
  readonly idempotency?: IdempotencyStore;
  /**
   * What one connection may send and hold, and how many there may be; what
   * `custody.limits` says where this is absent.
   */
  readonly limits?: Custody["limits"];
  /**
   * How long the server keeps what it has taken in servable to a device that was away; what
   * `custody.retention` says where this is absent.
   */
  readonly retention?: Custody["retention"];
  /** Where files are kept and how many there may be, on a server whose tables name any. */
  readonly files?: ServerFilesOptions;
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
  /** Re-issues, narrows or ends what this server signed for a user's devices, at once. */
  readonly access: ServerAccess;
  /** The files the server keeps, for its own code. */
  readonly files: ServerFiles;
  /** Adapter surface. The key it signs with, and what takes a file no row names from a partition. */
  readonly "~signer": Identity | undefined;
  readonly "~lent": OperatedLends;
  /** Adapter surface. What {@link Server.handler} answers beside {@link Server.routes}. */
  readonly "~mount": Mounted;
  /** Adapter surface. Has the server's own node hold one partition before its own code works in it. */
  readonly "~serve": (partition: string | undefined) => Promise<void>;
  /** Adapter surface. A user the app's own code names, as `call` takes a caller. */
  readonly "~callerNamed"?: ServerAuth["callerNamed"] | undefined;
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
const callerOptions = <R extends Router, C extends ColumnsMap, PC extends PresenceMap, F>(
  options: ServerOptions<R, C, PC, F>,
  procedures: R,
  mesh: Mesh<"sqlite", PC>,
): CallerOptions<R, PC> => {
  const built = { procedures, mesh };
  if (options.handlers !== undefined) Object.assign(built, { handlers: options.handlers });
  if (options.log !== undefined) Object.assign(built, { log: options.log });
  if (options.traceparent !== undefined) Object.assign(built, { traceparent: options.traceparent });
  return built;
};

const clock = (now: (() => Temporal.Instant) | undefined): (() => Temporal.Instant) =>
  now ?? (() => Temporal.Now.instant());

export async function createServer<
  // no procedures and no handlers is the relay: custody alone (book ch. 19)
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  // what the schema says is known about a user: what `auth.user` has to answer with
  S extends StandardSchemaV1 | undefined = undefined,
>(
  options: ServerOptions<R, C, PC, UserFields<S>> & { readonly schema: { readonly user?: S } },
): Promise<Server<R, PC>> {
  const {
    handlers: _handlers,
    watchdogs,
    authenticate,
    idempotency,
    http: _http,
    path: _path,
    auth,
    access: lifetime,
    secret,
    limits,
    retention,
    files: filesAsked,
    ...given
  } = options;
  // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
  const procedures = options.procedures ?? ({} as R);
  // refused before anything opens: a face that cannot be served is a mistake in the code
  const { path, routes, unserved, names, documents, openapi } = resolveFace(options);
  const log = createLogger(options.log);

  // SAFETY: the hooks read nothing of a user, whatever fields the schema gives one
  announceAuth(auth as Auth | undefined, log, options.schema.user);
  const { custody: _custody, ...meshOptions } = given;
  // a server given `auth` signs with one key it finds itself; any other is built as it was
  const clientOptions = await keyed(meshOptions, { secret, log, signs: auth !== undefined });
  // the same construction a device makes: a server is a node with extra duties (ch. 19)
  const client = createClient({ ...withoutOwnLinks(clientOptions), server: true });
  await client.$ready;
  for (const name of unserved) {
    const said = `${name} is in no version this server serves, and can be deleted`;
    log.warn("procedure.unserved", said, { fields: { name } });
  }

  /** What is asked of the rooms before they are open: assigned once they are. */
  const rooms = {
    join: (_room: string): Promise<void> => Promise.resolve(),
    hangUp: (_device: PeerId, _rooms: readonly string[]): Promise<void> => Promise.resolve(),
  };
  const signing = openServerAuth({
    // SAFETY: the user handed back to `memberships` and `active` is the one `user` answered with, fields and all
    auth: auth as Auth | undefined,
    access: lifetime,
    schema: options.schema,
    mesh: client.$mesh,
    identity: clientOptions.identity,
    storage: clientOptions.storage,
    now: clock(options.now),
    log,
    path,
    join: (room) => rooms.join(room),
    hangUp: (device, named) => rooms.hangUp(device, named),
  });
  const custody = signing.custody(
    withRoomOptions(given.custody, omitUndefined({ limits, retention })),
  );

  // a server whose database is its only store: its rooms keep no log, and what it remembers of
  // answered calls is in that database too (plan/api-redesign.md, 15.1)
  const oneCopy = await oneCopyRooms(clientOptions, custody, client.$mesh, clock(options.now), log);
  const files = await serveFiles({
    ...filesAsked,
    storage: clientOptions.storage,
    schema: options.schema,
    caller: signing.caller,
    path,
    now: clock(options.now),
    log,
  });
  const call = rememberAnswers(
    createCaller({
      ...callerOptions(options, procedures, client.$mesh),
      files: files.files,
    }),
    idempotency ?? keptAnswers(clientOptions.storage),
  );
  /** Who a request is from, where this server says: its own `authenticate`, or its `auth`. */
  const whoCalls = authenticate ?? signing.caller;
  const procedureHandler = createHandler(
    omitUndefined({
      routes,
      call,
      authenticate: whoCalls,
      server: { path, names },
      documents: documents.served,
    }),
  );
  // asked before anybody reads who the request is from: a page of another site is turned away
  const door = await openRequestDoor({
    custody,
    guarded: auth !== undefined,
    files: filesPath(path),
    log,
  });
  const handler = async (request: Request): Promise<Response> =>
    door(request) ??
    signing.take(request) ??
    (await files.answer(request)) ??
    procedureHandler(request);

  const stops = (watchdogs ?? []).map((start) => start(client));
  // a device reads a receipt signed by this server's key as "the server judged and stored this
  // write"; a room signs for whatever arrived, so it may not sign under the same key
  if (custody?.custody !== undefined && custody.identity?.peerId === client.$mesh.engine.peerId)
    panic(
      "custody.identity is this server's own key and custody.custody signs with it: a room's receipt means a write arrived, the server's means it was accepted, so give the rooms a key of their own",
    );
  const opened = await openCustody(custody, options.log, client.$transports, oneCopy);
  const { serving, inline, hold } = opened;
  Object.assign(rooms, omitUndefined({ join: hold, hangUp: opened.hangUp }));
  await signing.start();

  // custody first, because an upgrade and a room's GET are the only requests that are not a
  // procedure call, and both are told apart by the request alone
  // SAFETY: the two overloads differ only in whether Bun's server is passed, and `take` answers
  // `undefined` only on the path that took an upgrade, which needs it
  const fetch = ((request: Request, upgrading?: Upgrading) => {
    noteRemoteAddress(request, upgrading?.requestIP?.(request)?.address);
    return inline?.take(request, upgrading) ?? handler(request);
  }) as ServerFetch;

  const close = async () => {
    signing.stop();
    for (const stop of stops) stop();
    await serving?.stop();
    await client.$close();
    await inline?.stop();
    oneCopy?.close();
    files.close();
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
    access: signing.access,
    "~mount": mounted({
      path,
      access: signing.address,
      inline: inline !== undefined,
      documents: [...documents.served.keys()],
      files: files.any,
      door,
    }),
    files: files.files,
    "~serve": signing.serve,
    "~signer": clientOptions.identity,
    "~lent": lends(files, oneCopy),
    "~callerNamed": signing.callerNamed,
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
