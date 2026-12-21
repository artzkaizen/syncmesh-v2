import type { Logger } from "@syncmesh/engine";
import type { RelayPosture } from "@syncmesh/relay";

import { Result } from "@syncmesh/result";

/**
 * What a request that is not a socket has to pass before the server reads who it is from.
 * `undefined` admits; a `Response` is the refusal to send.
 */
export type RequestDoor = (request: Request) => Response | undefined;

export interface RequestDoorDeps {
  /** The rooms as the server serves them: the posture of their door, whose allowed origins are this door's. */
  readonly custody: { readonly posture?: RelayPosture } | undefined;
  /** Whether the server itself reads who a request is from, by an `auth` or an `authenticate`. */
  readonly guarded: boolean;
  readonly log: Logger;
}

/** Methods that change nothing. Another site's page cannot read their answer, so none is refused. */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
const JSON_TYPE = /^application\/(?:[\w.-]+\+)?json$/;

const refused = (status: number, code: string, message: string): Response =>
  Response.json({ code, message }, { status });

/** Whether a request that says what its body is says JSON. One that says nothing is not judged. */
const saysJson = (request: Request): boolean => {
  const said = request.headers.get("content-type");
  return said === null || JSON_TYPE.test((said.split(";")[0] ?? "").trim().toLowerCase());
};

const ADMIT: RequestDoor = () => undefined;

/**
 * The door of enrolment, of a `.server()` call and of every `.http` route. A browser sends the
 * person's cookie with a request any page makes, so a request that writes is held to the rule the
 * sync connection's door holds a socket to (`createRoomAccess` in `@syncmesh/relay`), over the
 * same list of allowed origins: an `Origin` on the list, or with no list the host's own. A
 * request with no `Origin` is no page's, and passes. A body that says it is anything but JSON is
 * not read, which is what an HTML form can send without asking.
 */
export async function openRequestDoor(deps: RequestDoorDeps): Promise<RequestDoor> {
  const { guarded, log } = deps;
  const posture = deps.custody?.posture;
  // loaded here, as the rooms are: a client's bundle never pulls the room host
  const relay = await Result.tryPromise({
    try: () => import("@syncmesh/relay"),
    catch: (cause) => cause,
  });
  if (relay.isErr()) {
    if (guarded || posture?.allowedOrigins !== undefined)
      log.warn(
        "access.failed",
        "this server reads who a request is from and cannot check the page it came from: install @syncmesh/relay, which holds the rule",
        { cause: relay.error },
      );
    return ADMIT;
  }
  // only the origin rule is asked of it: `verifyJoin` is there to say this door guards a sign-in
  const door = { verifyJoin: () => true, ...posture };
  const access = relay.value.createRoomAccess(door);
  return (request) => {
    if (READS.has(request.method)) return undefined;
    const host = request.headers.get("host") ?? new URL(request.url).host;
    if (!access.admitsOrigin(request.headers.get("origin"), host))
      return refused(
        403,
        "OriginNotAllowed",
        "this request was made by a page of another origin: list that origin in the server's allowed origins if its pages are yours",
      );
    if (!saysJson(request))
      return refused(415, "InputInvalid", "the request body must be sent as application/json");
    return undefined;
  };
}
