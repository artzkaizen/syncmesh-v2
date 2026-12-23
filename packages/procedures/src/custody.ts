import type { Mesh } from "@syncmesh/client";
import type { Log } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type {
  BunWebSocketHandlers,
  RelayHost,
  RelayHostOptions,
  SocketData,
  StartRelayOptions,
} from "@syncmesh/relay";

import { omitUndefined, panic } from "@syncmesh/result";

import type { OneCopy } from "./one-copy.js";

/**
 * The pure-custody configuration: a node that keeps a copy and is always on, and decides nothing.
 *
 * **A relay is not a tier** (book ch. 22). It is `createServer` with no `handlers` — the same
 * construction as the authority, minus the one thing an authority has: a body for a decision. It
 * verifies signatures and judges nothing, holds no issuer key, and every device on it holds the
 * whole room; what it adds over a phone is an address and an uptime.
 *
 * Saying that with a second entry point — `startRelay(port, …)` beside `createServer(…)` — made
 * it look like a different kind of thing, and the question it invited ("do I need a relay or a
 * server?") has no answer, because the difference is whether you passed `handlers`.
 *
 * The machinery is unchanged and is not re-implemented here; this is the door it is now behind.
 * It is loaded with a dynamic import so that a browser bundle that constructs a client never
 * pulls a WebSocket room host it can never run.
 */
export interface Custody extends StartRelayOptions {
  /**
   * A port of custody's own: a device dials `ws://host:port/<room>`, and procedures answer
   * elsewhere. Absent, custody rides the server's own port — `fetch` takes the upgrade and
   * `websocket` drives the sockets — which is the single-port recipe, and the ordinary one.
   */
  readonly port?: number;
  /**
   * How one room's log is opened, on a runtime other than Bun: `nodeRoomStore` from
   * `@syncmesh/relay-node`. Absent, Bun's own SQLite under `dataDir`.
   */
  readonly openRoomStore?: RelayHostOptions["openRoomStore"];
  /**
   * The rooms this server's own node joins at start, through a link that never leaves the
   * process, so it holds what those rooms hold and its own writes reach them. Only with custody
   * on the server's own port. It joins as any device does: in a grant-gated room its own grant
   * seats it. A room that comes to exist later is joined with `server.hold(room)`.
   */
  readonly join?: readonly string[];
}

/** What a server that serves custody on its own port answers with, beside the rest of its surface. */
export interface Serving {
  readonly port: number;
  readonly url: string;
  readonly stop: () => Promise<void>;
}

/** Bun's server, as the single-port fetch uses it: the upgrade, and where a request came from. */
export interface Upgrading {
  readonly upgrade: (request: Request, options: { readonly data: SocketData }) => boolean;
  /** The far end of a request's socket; what a sign-in that answers only this machine reads. */
  readonly requestIP?: (request: Request) => { readonly address: string } | null;
}

/**
 * Custody served through the server's own fetch: the room host, the part of a request that is
 * custody's to answer, and Bun's socket callbacks.
 *
 * `take` is `undefined` for a request that is not custody's — a procedure call — so the server's
 * fetch tries custody first and falls through. An upgrade is custody's; so is a plain `GET` on a
 * room's path, which is answered with the room described rather than a 426 nobody asked for.
 */
export interface InlineCustody {
  readonly host: RelayHost;
  readonly take: (
    request: Request,
    upgrading: Upgrading | undefined,
  ) => Promise<Response | undefined> | undefined;
  readonly websocket: BunWebSocketHandlers;
  readonly stop: () => Promise<void>;
}

const NO_UPGRADER =
  "syncmesh: custody is served on this port; hand Bun's server to fetch as its second argument so the socket can be upgraded";

/** The rooms' options with the server's log as theirs, unless custody named one of its own. */
const withLog = (options: StartRelayOptions, log: Log | undefined): StartRelayOptions =>
  options.log !== undefined || log === undefined ? options : { ...options, log };

export const serveCustody = async (
  { port, join: _join, ...options }: Custody,
  log?: Log,
): Promise<Serving> => {
  const { startRelay } = await import("@syncmesh/relay");
  if (port === undefined)
    throw new Error("serveCustody needs a port; inline custody is inlineCustody's");
  return startRelay(port, withLog(options, log));
};

/**
 * Joins this server's own node to rooms of the host it serves, in-process, each room once. One
 * transport per room, named `custody:<room>`, so `$status` and `$recovery` say which room a
 * reading is about.
 */
const createRoomJoiner = (
  transports: Mesh["transports"],
  host: RelayHost,
  oneCopy: OneCopy | undefined,
) => {
  const joining = new Map<string, Promise<void>>();
  const join = async (room: string): Promise<void> => {
    const relay = await import("@syncmesh/relay");
    // over one copy the room's log is this node's own: no event crosses the link either way
    const holds = oneCopy === undefined ? undefined : { cursors: () => oneCopy.runs(room) };
    const joined = await transports.add(
      relay.relayTransport(
        omitUndefined({
          dial: relay.hostDial(host, room),
          name: `custody:${room}`,
          partition: oneCopy === undefined ? undefined : room,
          holds,
        }),
      ),
    );
    if (joined.isErr())
      panic(
        `this server could not join its own room ${room}: ${joined.error.message}`,
        joined.error,
      );
  };
  return (room: string): Promise<void> => {
    const held = joining.get(room) ?? join(room);
    joining.set(room, held);
    return held;
  };
};

/** Hangs up on one device in the rooms named: the join it makes next is judged again (D24). */
const createHangUp =
  (host: RelayHost) =>
  async (device: PeerId, rooms: readonly string[]): Promise<void> => {
    for (const name of rooms) {
      const held = await host.acquire(name);
      held.room.reentitle([device]);
      held.release();
    }
  };

export const inlineCustody = async (
  { port: _port, join: _join, openRoomStore, ...given }: Custody,
  log?: Log,
  oneCopy?: OneCopy,
): Promise<InlineCustody> => {
  const relay = await import("@syncmesh/relay");
  const options = withLog(given, log);
  // a server that keeps one copy opens no room file: its rooms are slices of its own log
  const open =
    openRoomStore ??
    oneCopy?.openRoomStore ??
    relay.bunRoomStore(options.dataDir ?? ".syncmesh/relay", options.blobs !== false);
  const host = relay.createRelayHost({
    ...relay.hostTuning(options, open),
    // a one-copy server's rooms are its partitions, sealed and not side by side
    ...(oneCopy !== undefined && {
      roomVersions: (room: string) =>
        oneCopy.sealed(room) ? [relay.SEALED_EVENT_VERSION] : undefined,
    }),
  });
  return {
    host,
    take: (request, upgrading) => {
      if (relay.asksUpgrade(request))
        return upgrading === undefined
          ? Promise.resolve(new Response(NO_UPGRADER, { status: 426 }))
          : relay.upgradeRoom(host, request, (r, o) => upgrading.upgrade(r, o));
      if (request.method === "GET") return relay.describeRoom(host, request);
      return undefined;
    },
    websocket: relay.bunWebSocket(host),
    stop: () => host.close(),
  };
};

/**
 * Custody as a server was asked to serve it: on a port of its own, on the host's port, or not at
 * all. On the host's port, the server's own node joins the rooms `join` names.
 */
export const openCustody = async (
  custody: Custody | undefined,
  log: Log | undefined,
  transports: Mesh["transports"],
  oneCopy?: OneCopy,
): Promise<{
  readonly serving?: Serving;
  readonly inline?: InlineCustody;
  readonly hold?: (room: string) => Promise<void>;
  readonly hangUp?: (device: PeerId, rooms: readonly string[]) => Promise<void>;
}> => {
  if (custody === undefined) return {};
  // custody on its own port is the relay as it was; custody with none rides the host's server
  if (custody.port !== undefined) return { serving: await serveCustody(custody, log) };
  const inline = await inlineCustody(custody, log, oneCopy);
  // this node holds what its rooms hold, through a link that never leaves the process
  const hold = createRoomJoiner(transports, inline.host, oneCopy);
  await Promise.all((custody.join ?? []).map(hold));
  return { inline, hold, hangUp: createHangUp(inline.host) };
};
