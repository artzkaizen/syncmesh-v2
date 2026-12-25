import type { RelayHost } from "@syncmesh/relay";
import type { IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import { noteRemoteAddress } from "@syncmesh/procedures";
import { WebSocketServer } from "ws";

import { bindSocket, refuseUpgrade, upgradeRequest } from "./index.js";

/** A syncmesh server as it is put on a Node server, and which requests are its own. */
export interface NodeMounted {
  readonly path: string;
  readonly handler: (request: Request) => Promise<Response>;
  readonly custody: Pick<RelayHost, "gate" | "accept">;
  readonly answers: (method: string, pathname: string) => boolean;
  readonly connects: (pathname: string) => boolean;
}

/** A request's body as it arrives, with no more of it held than was asked for. */
const arriving = (message: IncomingMessage): ReadableStream<Uint8Array> => {
  const pieces: AsyncIterator<Uint8Array> = message[Symbol.asyncIterator]();
  return new ReadableStream({
    pull: async (into) => {
      const piece = await pieces.next();
      if (piece.done === true) into.close();
      else into.enqueue(new Uint8Array(piece.value));
    },
    cancel: () => void message.destroy(),
  });
};

/** Node's request as the web's, its body still arriving. */
const webRequest = (message: IncomingMessage): Request => {
  const head = upgradeRequest(message);
  const method = message.method ?? "GET";
  const { headers, url } = head;
  const reads = method === "GET" || method === "HEAD";
  const body = reads ? null : arriving(message);
  // `duplex` is what Node asks for beside a body that is still arriving; no DOM type names it
  const init = { method, headers, body, duplex: "half" as const };
  const request = new Request(url, init);
  noteRemoteAddress(request, message.socket.remoteAddress);
  return request;
};

/** The web's response onto Node's: written as it comes, since a connection's never ends. */
const send = async (response: Response, into: ServerResponse): Promise<void> => {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of response.headers) headers[name] = value;
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  into.writeHead(response.status, headers);
  into.flushHeaders();
  const reader = response.body?.getReader();
  into.on("close", () => void reader?.cancel().catch(() => undefined));
  for (;;) {
    const piece = await reader?.read();
    if (piece === undefined || piece.done || into.destroyed) break;
    if (!into.write(piece.value))
      await new Promise<void>((resolve) => {
        into.once("drain", resolve);
        into.once("close", resolve);
      });
  }
  into.end();
};

/**
 * Puts a syncmesh server on a Node server that is already somebody's: its own requests and
 * upgrades are taken, and every other one goes to the listeners that were there.
 *
 * @returns The way to take it off again.
 */
export function mountOnNode(http: Server, server: NodeMounted): () => void {
  const sockets = new WebSocketServer({ noServer: true });
  const pathname = (message: IncomingMessage): string =>
    new URL(message.url ?? "/", "http://localhost").pathname;

  // SAFETY: what a Node server's `request` listeners are
  const others = http.listeners("request") as RequestListener[];
  const onRequest: RequestListener = (message, response) => {
    if (!server.answers(message.method ?? "GET", pathname(message))) {
      if (others.length === 0) response.writeHead(404).end();
      for (const other of others) other.call(http, message, response);
      return;
    }
    void (async () => send(await server.handler(webRequest(message)), response))().catch(
      (cause: unknown) => response.destroy(cause instanceof Error ? cause : undefined),
    );
  };
  const onUpgrade = (message: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const at = pathname(message);
    // an upgrade under another path is another listener's: a dev server's own reload socket
    if (!server.connects(at)) return;
    void (async () => {
      const request = upgradeRequest(message);
      noteRemoteAddress(request, message.socket.remoteAddress);
      const room = decodeURIComponent(at.slice(server.path.replace(/\/+$/, "").length + 1));
      const refused = await server.custody.gate(request, room);
      if (refused !== undefined) return refuseUpgrade(socket, refused);
      sockets.handleUpgrade(message, socket, head, (ws) => {
        bindSocket(server.custody, ws, room);
      });
    })().catch(() => socket.destroy());
  };
  http.removeAllListeners("request");
  http.on("request", onRequest);
  http.on("upgrade", onUpgrade);
  return () => {
    http.off("request", onRequest);
    http.off("upgrade", onUpgrade);
    for (const other of others) http.on("request", other);
    for (const ws of sockets.clients) ws.close(1001, "the server is stopping");
    sockets.close();
  };
}
