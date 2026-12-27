/** The server on Bun's own: `Bun.serve(syncmesh(server))`. */
import type { ServerFetch } from "@syncmesh/procedures";
import type { BunWebSocketHandlers } from "@syncmesh/relay";

import { panic } from "@syncmesh/result";

import type { MountedServer } from "./mounts/mounted-server.js";

export type { MountedServer } from "./mounts/mounted-server.js";

/** What `Bun.serve` is handed: everything on the port is syncmesh's. */
export interface BunMount {
  readonly fetch: ServerFetch;
  readonly websocket: BunWebSocketHandlers;
}

/**
 * The whole server as `Bun.serve` takes it: the sync connection, enrolment, every `.http` route
 * and the OpenAPI document.
 *
 * @example
 * Bun.serve({ port: 3000, ...syncmesh(server) });
 *
 * @example An app with pages of its own answers them first.
 * const sync = syncmesh(server);
 * Bun.serve({ ...sync, routes: { "/": home } });
 */
export function syncmesh(server: MountedServer): BunMount {
  return {
    fetch: server.fetch,
    websocket: server.websocket ?? panic("this server serves no connections"),
  };
}
