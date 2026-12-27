/** The server in a Cloudflare Durable Object: `fetch = syncmesh(this.server)`. */
import type { DurableWebSocket } from "@syncmesh/cloudflare-do";

import { durableRelaySocket } from "@syncmesh/cloudflare-do";
import { asksUpgrade } from "@syncmesh/relay";
import { panic } from "@syncmesh/result";

import type { NodeServer } from "./node.js";

import { createMatcher } from "./mounts/mounted-server.js";

export type { NodeServer as DurableServer } from "./node.js";

/** The half of a socket pair an object keeps, as far as this file uses it. */
interface HeldSocket extends DurableWebSocket {
  /** How a binary frame is handed over; newer Workers hand over a `Blob` unless told. */
  binaryType: "arraybuffer" | "blob";
  readonly accept: () => void;
  readonly addEventListener: {
    (type: "message", listener: (event: { readonly data: ArrayBuffer | string }) => void): void;
    (type: "close" | "error", listener: (event: { readonly code?: number }) => void): void;
  };
}

/** Workers' own pair of connected sockets, and the response that hands one of them to a caller. */
interface WorkerGlobals {
  readonly WebSocketPair?: new () => { readonly 0: object; readonly 1: HeldSocket };
}

const SWITCHING = 101;

/** Answers an upgrade with one end of a pair, and gives the server the other. */
const connect = (server: NodeServer, room: string): Response => {
  // SAFETY: `WebSocketPair` is a global of the Workers runtime and of no other
  const { WebSocketPair } = globalThis as WorkerGlobals;
  if (WebSocketPair === undefined)
    return new Response("syncmesh/cloudflare runs in a Durable Object", { status: 426 });
  const { custody = panic("this server serves no connections") } = server;
  const { 0: theirs, 1: ours } = new WebSocketPair();
  // not a hibernating socket: the server holds its working state for as long as anybody is connected
  ours.binaryType = "arraybuffer";
  ours.accept();
  const session = custody.accept(durableRelaySocket(ours), room);
  ours.addEventListener("message", ({ data }) => {
    // the protocol is binary; a text frame is noise
    if (data instanceof ArrayBuffer) session.receive(new Uint8Array(data));
  });
  let over = false;
  const closed = ({ code }: { readonly code?: number }): void => {
    if (over) return;
    over = true;
    session.closed(code);
  };
  ours.addEventListener("close", closed);
  ours.addEventListener("error", closed);
  // SAFETY: `webSocket` is the Workers runtime's own addition to a response's options
  return new Response(null, { status: SWITCHING, webSocket: theirs } as ResponseInit);
};

/**
 * What a Durable Object answers its requests with: the sync connection, enrolment, every `.http`
 * route and the OpenAPI document. The object's SQLite is the server's database, and one object is
 * one server: send every request of an app to the same one.
 *
 * The object stays in memory while any device is connected to it, and is billed for that time.
 *
 * @param server What `createServer` returned, or its promise: an object's constructor cannot wait.
 *
 * @example
 * export class Sync extends DurableObject<Env> {
 *   #server = createServer({
 *     schema,
 *     procedures,
 *     database: drizzle(this.ctx.storage), // drizzle-orm/durable-sqlite
 *     auth,
 *     secret: this.env.SYNCMESH_SECRET,
 *   });
 *   override fetch = syncmesh(this.#server);
 * }
 *
 * export default {
 *   fetch: (request: Request, env: Env) => env.SYNC.getByName("main").fetch(request),
 * };
 */
export function syncmesh(
  server: NodeServer | Promise<NodeServer>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const running = await server;
    const { pathname } = new URL(request.url);
    const matches = createMatcher(running);
    if (!asksUpgrade(request) || !matches.connects(pathname)) return running.handler(request);
    const room = decodeURIComponent(pathname.slice(running.path.replace(/\/+$/, "").length + 1));
    const refused = await running.custody?.gate(request, room);
    return refused ?? connect(running, room);
  };
}
