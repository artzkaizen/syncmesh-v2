/** The server on a Node server: `syncmesh(server, http)`. */
import type { RelayHost } from "@syncmesh/relay";

import { mountOnNode } from "@syncmesh/relay-node/mount";
import { panic } from "@syncmesh/result";

import type { MountedServer } from "./mounts/mounted-server.js";

import { createMatcher } from "./mounts/mounted-server.js";

export type { MountedServer } from "./mounts/mounted-server.js";

/** A server that also hands out its rooms, which `createServer`'s does. */
export type NodeServer = MountedServer & {
  readonly custody?: Pick<RelayHost, "gate" | "accept"> | undefined;
};

/**
 * Puts the server on a `node:http` server, beside whatever it answers already: the sync
 * connection, enrolment, every `.http` route and the OpenAPI document. Call it after the app has
 * been handed to the server, so the app keeps every other request.
 *
 * @returns The way to take it off again.
 *
 * @example
 * const http = createHttpServer(app); // Express, Fastify's handler, or nothing
 * syncmesh(server, http);
 * http.listen(3000);
 */
export function syncmesh(server: NodeServer, http: Parameters<typeof mountOnNode>[0]): () => void {
  const { custody = panic("this server serves no connections"), handler, path } = server;
  return mountOnNode(http, { custody, handler, path, ...createMatcher(server) });
}
