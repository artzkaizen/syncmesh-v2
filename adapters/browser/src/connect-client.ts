import type { PeerId } from "@syncmesh/kernel";
import type { Router } from "@syncmesh/procedures";
import type { ActiveKeep, ActiveMode, ClientCore, DeviceId } from "@syncmesh/procedures/device";

import { serverLink } from "@syncmesh/procedures";
import { assembleClient, tabKeep } from "@syncmesh/procedures/device";

import type { ConnectOptions } from "./client.js";

import { followerMesh } from "./client.js";

export interface ConnectClientOptions<
  R extends Router,
  M extends ActiveMode = "ambient",
> extends Pick<ConnectOptions<R>, "link" | "procedures" | "schema"> {
  /** The server's sync path, for this tab's `.server()` calls. */
  readonly url?: string;
  /** The server's own device, where the origin's device was handed it and does not enrol by itself. */
  readonly server?: () => DeviceId | undefined;
  /** `"explicit"`: no call takes its partition from `client.active`. */
  readonly active?: M;
  /** Where this tab's active partitions are kept, in place of its session storage. */
  readonly keep?: ActiveKeep;
}

/**
 * A tab's client of the origin's one copy, in the shape `createClient` hands a device: the
 * procedures under `api`, and the members a tab can answer for across the port.
 *
 * `auth`, `active` and `status` are the device's own, read and steered across the port: a tab
 * that calls `client.auth.refresh()` has the one device ask the server again. Presence, files,
 * documents and recovery are on the client `createTabClient` makes, which also finds its own link.
 *
 * @example
 * const client = connectClient({ link, schema, procedures, url: "/sync" });
 * const notes = await client.api.notes.list();
 */
export function connectClient<R extends Router, M extends ActiveMode = "ambient">(
  options: ConnectClientOptions<R, M>,
): ClientCore<R, M> {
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
  return assembleClient<R, Record<string, never>, M>({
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
    // a host that keeps no access never answers, and the client reads as it did before
    access: options.url === undefined ? undefined : mesh.access(),
    keep: options.keep ?? tabKeep(options.url ?? ""),
    explicit: options.active === "explicit",
  });
}
