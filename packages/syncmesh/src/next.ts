/** The server in a Next.js route: `export const { GET, POST, … } = syncmesh(server)`. */
import type { MountedServer } from "./mounts/mounted-server.js";

export type { MountedServer } from "./mounts/mounted-server.js";

type RouteHandler = (request: Request) => Promise<Response>;

export interface NextMount {
  readonly GET: RouteHandler;
  readonly POST: RouteHandler;
  readonly PUT: RouteHandler;
  readonly PATCH: RouteHandler;
  readonly DELETE: RouteHandler;
}

/**
 * The server as the methods of a catch-all route, for everything under its sync path and its
 * `http.base`. A Next.js route opens no WebSocket, so devices connect over an HTTP stream: they do
 * it by themselves, and `client.status` says so.
 *
 * Next must run as one long-lived process (`next start`). A serverless function ends before a
 * device's connection does, and `createServer` refuses to start in one.
 *
 * @param server The server, or the promise `createServer` returned: a route file cannot await it
 *   and export its methods too.
 *
 * @example
 * // app/[...path]/route.ts
 * export const { GET, POST, PUT, PATCH, DELETE } = syncmesh(server);
 * export const dynamic = "force-dynamic";
 */
export function syncmesh(server: MountedServer | Promise<MountedServer>): NextMount {
  const answer: RouteHandler = async (request) => (await server).handler(request);
  return { GET: answer, POST: answer, PUT: answer, PATCH: answer, DELETE: answer };
}
