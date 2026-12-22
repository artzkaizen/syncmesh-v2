import type { Logger } from "@syncmesh/engine";

import { Result } from "@syncmesh/result";

import type { GrantCache } from "./grant-cache.js";
import type { createRoomAccess } from "./posture.js";
import type { OpenedRoom } from "./rooms.js";

import { sentTo } from "./posture.js";

/**
 * What stands between a request and a socket on any host: the posture's questions, the capacity
 * caps, and the saying of what came of each (D51).
 */

/** What a socket is hung up on with when the room it dialled could not be opened. */
export const ROOM_UNAVAILABLE = "room-unavailable";

/** Why a socket is closed that brought more than the room may keep waiting: it joins again and resumes. */
export const BROUGHT_TOO_MUCH = "brought more than may wait here";

/** The header a refusal carries its reason in, for the client and for the host's log alike. */
export const REFUSAL_HEADER = "x-syncmesh-refusal";

const refusal = (reason: string, status: number, text: string): Response =>
  new Response(text, { status, headers: { [REFUSAL_HEADER]: reason } });

/** The posture's three questions, in the order they get cheaper to fail; `undefined` admits. */
export const postureGate =
  (access: ReturnType<typeof createRoomAccess>) =>
  async (request: Request, room: string): Promise<Response | undefined> => {
    if (!access.admitsOrigin(request.headers.get("origin"), sentTo(request)))
      return refusal("origin", 403, "syncmesh relay: origin not allowed");
    if (!access.announces(room))
      return refusal("no-such-room", 404, "syncmesh relay: no such room");
    if (!(await access.admitsJoin(request, room)))
      return refusal("join-refused", 403, "syncmesh relay: join refused");
    return undefined;
  };

/**
 * The answer to an upgrade that a capacity cap turned away: 503, because a reconnect retries and
 * the seat may be free by then. Shared by every host so a client sees one refusal for all caps.
 */
export const capacityRefusal = (): Response =>
  refusal("capacity", 503, "syncmesh relay: at capacity, retry shortly");

/** Everything that turns a request away before a socket exists, in refusal order. */
export const createGate = (
  access: ReturnType<typeof createRoomAccess>,
  atCapacity: (room: string) => boolean,
): ((request: Request, room: string) => Promise<Response | undefined>) => {
  const posture = postureGate(access);
  return (request: Request, room: string): Promise<Response | undefined> =>
    atCapacity(room) ? Promise.resolve(capacityRefusal()) : posture(request, room);
};

/** A room's name as the fields of a log entry: nothing, unless the host asked for names (D51). */
type Named = (room: string) => Readonly<Record<string, string>>;

type Gate = (request: Request, room: string) => Promise<Response | undefined>;

/** A gate that says each refusal: its status and its reason, before any socket exists. */
export const saidGate =
  (ask: Gate, log: Logger, named: Named): Gate =>
  async (request, room) => {
    const refused = await ask(request, room);
    if (refused !== undefined)
      log.info("relay.socket.refused", "a socket was refused before the upgrade", {
        fields: {
          ...named(room),
          status: refused.status,
          reason: refused.headers.get(REFUSAL_HEADER) ?? "",
        },
      });
    return refused;
  };

type Opening = (name: string, grants: GrantCache) => Promise<OpenedRoom>;

/** `open`, saying what came of it: a room that opened, or the failure that kept it shut. */
export const saidOpening =
  (open: Opening, log: Logger, named: Named): Opening =>
  async (name, grants) => {
    const opened = await Result.tryPromise({
      try: () => open(name, grants),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (opened.isErr()) {
      log.error("relay.room.failed", `a room failed to open: ${opened.error.message}`, {
        fields: named(name),
        cause: opened.error,
      });
      throw opened.error;
    }
    log.info("relay.room.opened", "a room opened", { fields: named(name) });
    return opened.value;
  };
