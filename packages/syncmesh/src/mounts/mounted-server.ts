import type { ServerFetch } from "@syncmesh/procedures";
import type { Mounted } from "@syncmesh/procedures";
import type { BunWebSocketHandlers } from "@syncmesh/relay";

/** The server a mount puts on a host's port: what `createServer` answers satisfies it. */
export interface MountedServer {
  readonly path: string;
  readonly routes: readonly { readonly method: string; readonly path: string }[];
  readonly fetch: ServerFetch;
  readonly handler: (request: Request) => Promise<Response>;
  readonly websocket?: BunWebSocketHandlers | undefined;
  readonly "~mount": Pick<Mounted, "served">;
}

/** One address a server answers, in the host's own router: `*` is the rest of the path. */
export interface MountedAddress {
  readonly method: string;
  readonly path: string;
}

/** Every address a server answers over HTTP, a path's fields written `{id}`. */
export const mountedAddresses = (server: MountedServer): readonly MountedAddress[] => [
  ...server.routes.map(({ method, path }) => ({ method, path })),
  ...server["~mount"].served,
];

const escaped = (literal: string): string => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A path as the pattern a request's own is held against. */
const pathPattern = (path: string): RegExp =>
  new RegExp(
    `^${path
      .split(/(\{[^{}/]+\}|\*$)/)
      .map((part) => (part === "*" ? ".+" : part.startsWith("{") ? "[^/]+" : escaped(part)))
      .join("")}/?$`,
  );

/**
 * Whether a request is one the server answers, for a host that keeps everything else: a procedure's
 * route, one of its own addresses, or a connection under its sync path.
 */
export function createMatcher(server: MountedServer) {
  const patterns = mountedAddresses(server).map(({ method, path }) => ({
    method,
    pattern: pathPattern(path),
  }));
  const rooms = `${server.path.replace(/\/+$/, "")}/`;
  return {
    answers: (method: string, pathname: string): boolean =>
      patterns.some((each) => each.method === method && each.pattern.test(pathname)),
    connects: (pathname: string): boolean => pathname.startsWith(rooms),
  };
}
