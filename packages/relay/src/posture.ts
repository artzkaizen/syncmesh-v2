import type { Log } from "@syncmesh/engine";

import { consoleLog } from "@syncmesh/engine";
import { Result, panic } from "@syncmesh/result";

import type { RoomTrust } from "./trust.js";

/**
 * Who gets in, split the way automerge-repo's share policy splits it: **announce** — may a name
 * nobody told us about become a room at all — separate from **access**, the operator's word on
 * one request for one room. Two questions because they have different answers: a relay can be
 * happy to serve the rooms it was told about while refusing to invent new ones on a stranger's
 * say-so, and no single predicate can say that.
 *
 * Then **trust**, the read gate (D40): the issuer keys whose grants seat a device, and through
 * them which partitions each socket is served. The relay still holds no private key and reads no
 * payload; a gated room narrows by the partition every event core carries in the clear, and a
 * partition whose content the operator must not read is sealed besides (RFC-0017).
 */
export interface RelayPosture {
  /**
   * Origins allowed to upgrade. Absent admits every origin, which is the only honest default for
   * a relay with non-browser clients, with one exception: beside {@link RelayPosture.verifyJoin}
   * a stated origin must be the request's own: its scheme, host and port. `verifyJoin` usually reads a session cookie,
   * and a browser sends that cookie with a WebSocket opened from any page, so without the check
   * another site could open this socket as the signed-in person. List the origins of your own
   * pages here when they are served from another host, or when a proxy in front rewrites `Host`.
   */
  readonly allowedOrigins?: readonly string[];
  /** Rooms this relay was told about, by the name their path carries; `/` names `main`. */
  readonly rooms?: readonly string[];
  /**
   * Whether a name nobody registered becomes a room. Default `true` — any path opens a log.
   * `false` is the server mode: it serves `rooms` and refuses the rest.
   *
   * A `rooms` list with `announce` left on restricts nothing. The two are one setting stated in
   * two halves on purpose: a list that silently became a firewall the first time somebody added
   * an entry to it is exactly the surprise a security posture must not spring.
   */
  readonly announce?: boolean;
  /**
   * Access: the last word on one upgrade, with the request in hand — a cookie, a bearer token,
   * a signed room ticket. Refusal is a 403 before any socket exists, so a rejected client never
   * costs the room a connection.
   */
  readonly verifyJoin?: (request: Request, room: string) => boolean | Promise<boolean>;
  /**
   * The issuers whose grants seat a device, which makes every room grant-gated (D40): a joiner is
   * served only the partitions its verified grant names, and a grant that narrows or lapses hangs
   * up on its socket.
   */
  readonly trust?: RoomTrust;
  /**
   * Says, on purpose, that this relay gates nothing: a room name is a bearer secret. The hosted
   * presets refuse to start with neither this nor {@link trust}; the in-process `startRelay` is
   * open by default and needs neither.
   */
  readonly open?: boolean;
}

/** What an open relay says once, at start (D40), in the words RFC-0017 uses. */
export const BEARER_SECRET = "a room name is a bearer secret";

/**
 * The hosted presets' posture check (D40): a definition mistake, so it throws. A relay that will
 * face the internet states who reads it — `trust`, or `open: true` — rather than inheriting
 * "everyone" from a default nobody chose. `announce` defaults to off on the same presets, so a
 * name nobody listed in `rooms` is not opened on a stranger's say-so; `own` lists the rooms a host
 * serves by construction — a Durable Object's own name.
 */
export function hostedPosture(
  posture: RelayPosture | undefined,
  own: readonly string[] = [],
  log: Log = consoleLog,
): RelayPosture {
  if (posture?.trust === undefined && posture?.open !== true)
    panic(
      `a hosted relay needs posture.trust (the issuers whose grants seat a device) or posture.open: true, and open means ${BEARER_SECRET}`,
    );
  // said once, at start, where an operator reads it: the one posture that gates nothing
  if (posture.trust === undefined)
    log({
      level: "warn",
      event: "relay.posture.open",
      message: `the relay's posture is open: ${BEARER_SECRET}`,
      fields: {},
    });
  return { announce: false, ...posture, rooms: [...(posture.rooms ?? []), ...own] };
}

/** Where a request was sent, as the server it reached saw it. */
export interface SentTo {
  /** `"https"` or `"http"`: the request's own, or what a forwarder in front says it came in over. */
  readonly scheme: string;
  /** The `Host` it named, with its port where it gave one. */
  readonly host: string;
}

/** The scheme a `Forwarded` header's first entry names with `proto=`, when it names one. */
const forwardedScheme = (header: string | null): string | undefined =>
  header
    ?.split(",")[0]
    ?.split(";")
    .map((pair) => pair.trim().toLowerCase())
    .find((pair) => pair.startsWith("proto="))
    ?.slice("proto=".length)
    .replaceAll('"', "");

/**
 * Where a request was sent: its own scheme, or the one a forwarder in front says it came in
 * over, and the host it named. No page can make a browser put a forwarder's header on a request
 * to another site, so what it says is the proxy's word or the caller's own.
 */
export const sentTo = (request: Request): SentTo => {
  const url = new URL(request.url);
  const forwarded =
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() ??
    forwardedScheme(request.headers.get("forwarded"));
  return {
    scheme: forwarded === undefined || forwarded === "" ? url.protocol.replace(":", "") : forwarded,
    host: request.headers.get("host") ?? url.host,
  };
};

/** The posture as the questions one upgrade has to pass, in the order they get cheaper to fail. */
export interface RoomAccess {
  /**
   * `origin` is what the client said about itself — `null` when it said nothing — and `sent`
   * where the request was sent. A stated origin off the list is refused, and with `verifyJoin`
   * and no list, one that is not the request's own: the same scheme, host and port. A request
   * with none is admitted, because `Origin` is a browser's own declaration and refusing its
   * absence turns away every server-side client while stopping no attacker, who would simply
   * omit it.
   */
  readonly admitsOrigin: (origin: string | null, sent?: SentTo | null) => boolean;
  readonly announces: (room: string) => boolean;
  readonly admitsJoin: (request: Request, room: string) => Promise<boolean>;
}

/**
 * Whether an `Origin` is the one a request was sent to: the same scheme, host and port. A page
 * served over TLS whose request reached this server as plain HTTP came through something that
 * ended TLS in front of it and said nothing, so it is held to the host and port alone; a page
 * served without TLS is never the origin of a request that came in over it. An origin that will
 * not parse is nobody's.
 */
const sameOrigin = (origin: string, sent: SentTo | null): boolean =>
  sent !== null &&
  Result.try({
    try: () => {
      const page = new URL(origin);
      const scheme = page.protocol === "https:" && sent.scheme === "http" ? "https" : sent.scheme;
      return page.origin === new URL(`${scheme}://${sent.host}`).origin;
    },
    catch: () => false,
  }).unwrapOr(false);

export function createRoomAccess(posture: RelayPosture = {}): RoomAccess {
  return {
    admitsOrigin: (origin, sent) => {
      if (origin === null) return true;
      if (posture.allowedOrigins !== undefined) return posture.allowedOrigins.includes(origin);
      // a cookie-guarded socket and no list: the page that opens it must be this origin's own
      return posture.verifyJoin === undefined || sameOrigin(origin, sent ?? null);
    },
    announces: (room) => posture.announce !== false || posture.rooms?.includes(room) === true,
    admitsJoin: async (request, room) => (await posture.verifyJoin?.(request, room)) ?? true,
  };
}
