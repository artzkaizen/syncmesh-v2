import type { Mounted, ProcedureRoute } from "@syncmesh/procedures";
import type { RelayHost, SocketSession } from "@syncmesh/relay";

import { noteRemoteAddress } from "@syncmesh/procedures";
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
  readonly custody?: Pick<RelayHost, "gate" | "accept"> | undefined;
  /** The server's own handler: who is calling is what the server was told at construction. */
  readonly handler: (request: Request) => Promise<Response>;
  /**
   * What `handler` answers beside the routes, and the sync path of a server that keeps the door
   * of its own rooms.
   */
  readonly "~mount"?: Partial<Mounted> | undefined;
}

export interface MountOptions {
  /**
   * The path the sync rooms are served under: `"/sync"` serves a room at `/sync/<room>`.
   * Absent, a server given `auth` serves them under its own sync path, and any other adds no
   * socket route.
   */
  readonly rooms?: string;
}

/** The methods Elysia routes; a procedure declared with another cannot be mounted here. */
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** The far end of a request's socket, as Bun's server tells it. */
interface Listening {
  readonly requestIP?: (request: Request) => { readonly address: string } | null;
}

/** A request for a room's socket, before the upgrade. */
interface Knocking {
  readonly request: Request;
  readonly params: { readonly room: string };
  readonly server?: Listening | null;
  readonly status: (code: number, body: string) => object;
}

/** Says where a request came from, for a sign-in that answers only this machine. */
const located = (request: Request, server: Listening | null | undefined): Request => {
  noteRemoteAddress(request, server?.requestIP?.(request)?.address);
  return request;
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
      const refused = await rooms.gate(located(asked.request, asked.server), asked.params.room);
      return refused ? asked.status(refused.status, await refused.text()) : {};
    },
  };
  return { sessions, door };
};

/**
 * The plugin: `app.use(syncmesh(server))`. For a server given `auth` that is the sync connection,
 * enrolment, every `.http` route and the OpenAPI document.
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

  const under = options.rooms ?? server["~mount"]?.rooms;
  if (under !== undefined) {
    const rooms = server.custody ?? panic("`rooms` needs a server built with `custody`");
    const { sessions, door } = roomSockets(rooms);
    app.use(websocket()).ws(`${under}/:room`, {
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
  // syncmesh writes a path parameter as `{id}`, Elysia as `:id`
  const routed = (path: string): string => path.replaceAll(/\{(\w+)\}/g, ":$1");
  for (const { method, path } of [...server.routes, ...(server["~mount"]?.served ?? [])])
    // the server reads the request itself: its body is left unparsed for it
    app.route(
      METHODS.find((known) => known === method) ??
        panic(`${path} is declared ${method}, which Elysia does not route`),
      routed(path),
      { parse: "none" },
      ({ request, server: bun }) => handler(located(request, bun)),
    );
  return app;
}
