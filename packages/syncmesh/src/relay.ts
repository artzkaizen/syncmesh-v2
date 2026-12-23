/** A relay with no database: `Bun.serve(syncmesh(createRelay()))`. */
import type { Log } from "@syncmesh/engine";
import type { ServerFetch } from "@syncmesh/procedures";
import type { BunWebSocketHandlers, RelayHost, RoomStore } from "@syncmesh/relay";

import { configuredKey } from "@syncmesh/procedures/internal";
import {
  asksUpgrade,
  bunRoomStore,
  bunWebSocket,
  createRelayHost,
  describeRoom,
  hostTuning,
  upgradeRoom,
  versionsByName,
} from "@syncmesh/relay";
import { panic } from "@syncmesh/result";

import type { MountedServer } from "./mounts/mounted-server.js";

const REFUSED = "This address carries a group's connections and nothing else.";

/** What a relay is made from. */
export interface RelayOptions {
  /** Where its connections are answered. Default `"/sync"`. */
  readonly path?: string;
  /** Where it keeps what it carries, one SQLite file for each group. Default `.syncmesh/relay`. */
  readonly dataDir?: string;
  /**
   * The relay's own signing key, 32 bytes as hex, when it should not come from `SYNCMESH_SECRET`
   * (`bunx syncmesh secret` prints one). With it the relay signs for what it keeps, and a device
   * stops counting those writes as held by nobody else. With none it signs nothing.
   */
  readonly secret?: string;
  readonly log?: Log;
}

/** A relay, for any host a server mounts on: `syncmesh(relay)` from `syncmesh/bun`, `/node` or `/hono`. */
export interface Relay extends MountedServer {
  readonly fetch: ServerFetch;
  readonly websocket: BunWebSocketHandlers;
  readonly custody: RelayHost;
  /** Hangs up on every device and lets the files go. */
  readonly close: () => Promise<void>;
}

/** A group's room, as a client names it: a name is also a file's, so nothing else is let near one. */
const ROOM = /^(?:sealed-)?[\da-f]{64}$/;

/** One file per group, over whichever SQLite the runtime has. */
const kept =
  (dataDir: string) =>
  async (room: string): Promise<RoomStore> => {
    if (!ROOM.test(room)) panic(REFUSED);
    if ("Bun" in globalThis) return bunRoomStore(dataDir, true)(room);
    return (await import("@syncmesh/relay-node")).nodeRoomStore(dataDir)(room);
  };

/**
 * A place where the devices of a group with no server meet when no radio reaches between them: it
 * forwards and keeps what they signed, and judges none of it. It needs no database, no schema and
 * no keys, and it can read what it carries unless the table is sealed.
 *
 * Give the clients its address as `relay`. A group meets under a name made from the key that signs
 * its access, and whoever knows that name is let in; a device then believes nothing the group's own
 * key did not let in.
 *
 * @example
 * import { syncmesh } from "syncmesh/bun";
 * import { createRelay } from "syncmesh/relay";
 *
 * Bun.serve({ port: 3000, ...syncmesh(createRelay()) });
 */
export function createRelay(options: RelayOptions = {}): Relay {
  const { path = "/sync", dataDir = ".syncmesh/relay", log } = options;
  const identity = configuredKey(options.secret);
  const tuning = {
    // whoever knows a group's room may be in it: the name is made from the group's own key
    posture: { open: true },
    // a receipt is only true under a key that outlives the files it speaks for
    ...(identity !== undefined && { identity, custody: {} }),
    ...(log !== undefined && { log }),
  };
  const host = createRelayHost({
    ...hostTuning(tuning, kept(dataDir)),
    roomVersions: versionsByName,
  });
  const base = `${path.replace(/\/+$/, "")}/`;
  /** The room a request names under the relay's path; none where it names something else. */
  const named = (request: Request): string | undefined => {
    const { pathname } = new URL(request.url);
    const room = pathname.startsWith(base) ? pathname.slice(base.length) : "";
    return ROOM.test(room) ? room : undefined;
  };
  const refused = (): Response => new Response(REFUSED, { status: 404 });
  const handler = async (request: Request): Promise<Response> => {
    const room = named(request);
    return room === undefined || request.method !== "GET"
      ? refused()
      : describeRoom(host, request, room);
  };
  // SAFETY: with nothing to upgrade by there is always a response, which is what the overload says
  const fetch = (async (request, upgrading) => {
    if (upgrading === undefined || !asksUpgrade(request)) return handler(request);
    const room = named(request);
    if (room === undefined) return refused();
    return upgradeRoom(host, request, (asked, data) => upgrading.upgrade(asked, data), room);
  }) as ServerFetch;
  return {
    path,
    routes: [],
    fetch,
    handler,
    websocket: bunWebSocket(host),
    custody: host,
    close: () => host.close(),
    "~mount": { served: [] },
  };
}
