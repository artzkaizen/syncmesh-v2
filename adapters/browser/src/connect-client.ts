import type { PeerId } from "@syncmesh/kernel";
import type { Router } from "@syncmesh/procedures";
import type { ClientCore, DeviceId } from "@syncmesh/procedures/device";

import { serverLink } from "@syncmesh/procedures";
import { assembleClient } from "@syncmesh/procedures/device";

import type { ConnectOptions } from "./client.js";

import { followerMesh } from "./client.js";

export interface ConnectClientOptions<R extends Router> extends Pick<
  ConnectOptions<R>,
  "link" | "procedures" | "schema"
> {
  /** The server's sync path, for this tab's `.server()` calls. */
  readonly url?: string;
  /** The server's own device, once known: what a write's `accepted` is read from. */
  readonly server?: () => DeviceId | undefined;
}

/**
 * A tab's client of the origin's one copy, in the shape `createClient` hands a device: the
 * procedures under `api`, and the members a tab can answer for across the port.
 *
 * Presence, files, documents, recovery and signing out are the device's, and the port does not
 * carry them yet, so they are not on a tab's client.
 *
 * @example
 * const client = connectClient({ link, schema, procedures, url: "/sync" });
 * const notes = await client.api.notes.list();
 */
export function connectClient<R extends Router>(options: ConnectClientOptions<R>): ClientCore<R> {
  const mesh = followerMesh(options);
  let self: PeerId | undefined;
  // the origin's name, and the device's first reading: nothing is drawn as "not heard yet"
  const ready = Promise.all([mesh.selfId(), mesh.heard()]).then(([id]) => {
    self = id;
  });
  // a tab that awaits nothing still must not turn a dead port into an unhandled rejection
  let refused: Error | undefined;
  ready.catch((cause: unknown) => {
    refused = cause instanceof Error ? cause : new Error(String(cause));
  });
  return assembleClient<R, Record<string, never>>({
    seat: {
      lazy: {
        current: () => (self === undefined ? undefined : { ...mesh, self }),
        ready,
        schema: options.schema,
      },
      facts: () => mesh,
      refused: () => refused,
      close: mesh.stop,
    },
    procedures: options.procedures,
    link: options.url === undefined ? undefined : serverLink(options.url),
    server: () => options.server?.(),
    expectsServer: options.url !== undefined || options.server !== undefined,
  });
}
