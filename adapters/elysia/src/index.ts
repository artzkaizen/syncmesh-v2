import type { Caller, ProcedureCall, ProcedureRoute, ServedAddress } from "@syncmesh/procedures";
import type { RelayHost, SocketSession } from "@syncmesh/relay";

import { REQUEST_ID_HEADER, httpAnswer } from "@syncmesh/procedures";
import { bunRelaySocket } from "@syncmesh/relay";
import { panic } from "@syncmesh/result";
import { Elysia } from "elysia";
import { websocket } from "elysia/websocket";

/**
 * syncmesh inside an Elysia app, on the app's own port.
 *
 * - Every `.http` route is a route of the app, under the server's base and versions, run as
 *   whoever the server's sign-in says the request is from.
 * - The `.server()` calls devices make, and the OpenAPI document, are answered at the addresses
 *   the server names.
 * - The sync rooms are one socket route. A request the server's posture refuses never gets a
 *   socket.
 *
 * syncmesh opens no server of its own: this is a plugin the app `use`s.
 */

/** The syncmesh server as this plugin mounts it: what `createServer` answers satisfies it. */
export interface MountedServer {
  readonly routes: readonly ProcedureRoute[];
  readonly call: ProcedureCall;
  readonly custody?: Pick<RelayHost, "gate" | "accept"> | undefined;
  /** The server's own handler: who is calling is what the server was told at construction. */
  readonly handler?: ((request: Request) => Promise<Response>) | undefined;
  /** What `handler` answers beside the routes: the `.server()` calls and the OpenAPI documents. */
  readonly "~mount"?: { readonly served: readonly ServedAddress[] } | undefined;
}

export interface MountOptions {
  /**
   * Who a request is: the app's own sign-in, read off the request. `undefined` is nobody, who
   * reads no rows and writes nothing.
   *
   * @deprecated Say it once, where the server is made (`authenticate`): absent here, every
   * request is answered by the server's own handler, as whoever the server says it is from.
   */
  readonly caller?: (request: Request) => Promise<Caller | undefined> | Caller | undefined;
  /**
   * The path the sync rooms are served under: `"/sync"` serves a room at `/sync/<room>`.
   * Absent, no socket route is added.
   */
  readonly rooms?: string;
}

/** The methods Elysia routes; a procedure declared with another cannot be mounted here. */
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** A request for a room's socket, before the upgrade. */
interface Knocking {
  readonly request: Request;
  readonly params: { readonly room: string };
  readonly status: (code: number, body: string) => object;
}

/** What rides beside a call's input: who is asking, the id a retry is answered under, the trace. */
const beside = async (request: Request, options: MountOptions) => {
  const given = {};
  const caller = await options.caller?.(request);
  if (caller !== undefined) Object.assign(given, { caller });
  const requestId = request.headers.get(REQUEST_ID_HEADER);
  if (requestId !== null) Object.assign(given, { requestId });
  const traceparent = request.headers.get("traceparent");
  if (traceparent !== null) Object.assign(given, { traceparent });
  return given;
};

/**
 * The socket route's hooks for a room host.
 *
 * The door is a route-local `derive`: it runs once, before the upgrade. Elysia runs a socket
 * route's other hooks, `beforeHandle` among them, again for every message, which would judge
 * the caller once per sync frame. Its types for a socket route do not name `derive`, so the
 * hook is declared here with its own and spread in.
 */
const roomSockets = (rooms: Pick<RelayHost, "gate" | "accept">) => {
  const sessions = new WeakMap<object, SocketSession>();
  const door = {
    derive: async (asked: Knocking) => {
      const refused = await rooms.gate(asked.request, asked.params.room);
      return refused ? asked.status(refused.status, await refused.text()) : {};
    },
  };
  return { sessions, door };
};

/**
 * The plugin: `app.use(syncmesh(server, { rooms: server.path }))`.
 *
 * Use it before the app's own hooks. A hook the app adds earlier would run for these routes
 * too, and for a socket route that is once per sync frame.
 *
 * @example
 * const app = new Elysia()
 *   .use(syncmesh(server, { rooms: server.path }))
 *   .get("/health", () => "ok");
 */
export function syncmesh(server: MountedServer, options: MountOptions = {}): Elysia {
  const app = new Elysia({ name: "syncmesh" });

  if (options.rooms !== undefined) {
    const rooms = server.custody ?? panic("`rooms` needs a server built with `custody`");
    const { sessions, door } = roomSockets(rooms);
    app.use(websocket()).ws(`${options.rooms}/:room`, {
      ...door,
      open({ raw, params }) {
        sessions.set(raw, rooms.accept(bunRelaySocket(raw), params.room));
      },
      // the protocol is binary: text is noise
      message({ raw }, frame) {
        if (frame instanceof Uint8Array) sessions.get(raw)?.receive(frame);
      },
      drain({ raw }) {
        sessions.get(raw)?.drain();
      },
      close({ raw }, code) {
        sessions.get(raw)?.closed(code);
      },
    });
  }

  const { handler } = server;
  for (const route of server.routes) {
    const method =
      METHODS.find((routed) => routed === route.method) ??
      panic(`${route.name} is declared ${route.method}, which Elysia does not route`);
    // syncmesh writes a path parameter as `{id}`, Elysia as `:id`
    const path = route.path.replaceAll(/\{(\w+)\}/g, ":$1");
    if (options.caller === undefined && handler !== undefined) {
      // the server reads the request itself: its body is left unparsed for it
      app.route(method, path, { parse: "none" }, ({ request }) => handler(request));
      continue;
    }
    app.route(method, path, async ({ request, params, query, body, status }) => {
      // A GET carries its input in the query string, every other method in the body. A path
      // parameter wins over both: the id a route was guarded by is the id the procedure is given.
      const sent = route.method === "GET" ? query : body;
      const input = route.params.length === 0 ? sent : Object.assign({}, sent, params);
      const ended = await server.call(route.name, input, await beside(request, options));
      const answer = httpAnswer(ended);
      return status(answer.status, answer.body);
    });
  }
  if (handler !== undefined)
    for (const address of server["~mount"]?.served ?? [])
      app.route(address.method, address.path, { parse: "none" }, ({ request }) => handler(request));
  return app;
}
