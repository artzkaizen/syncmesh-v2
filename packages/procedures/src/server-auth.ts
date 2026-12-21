import type { Mesh, Trust } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { SqlDriver } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { AccessSchema } from "./access/choice.js";
import type { AccessOptions, Auth, ServerAccess } from "./auth.js";
import type { Caller } from "./caller.js";
import type { Custody } from "./custody.js";

import { accessPath, serveAccess } from "./access/http.js";
import { openAccess } from "./access/server.js";
import { authHooks } from "./auth.js";
import { openMemory } from "./install-memory.js";
import { inProduction, resolveServerKey } from "./server-key.js";

/** How long a device's access lasts when the app says nothing (plan/api-redesign.md, 5.4). */
export const DEFAULT_LIFETIME = Temporal.Duration.from({ days: 7 });

/** `server.access` on a server that was given no `auth`: there is nothing it could re-issue from. */
export const NO_ACCESS: ServerAccess = {
  refresh: () =>
    Promise.reject(new Error("this server was built without `auth`, so it signs no access")),
  revoke: () =>
    Promise.reject(new Error("this server was built without `auth`, so it signs no access")),
};

/**
 * The identity and trust of a server that was given `auth`: one key, which signs access and
 * the server's own writes, and which every device takes corrections and withdrawals from.
 */
export async function signingTrust(given: {
  readonly identity?: Identity | undefined;
  readonly trust?: Trust | undefined;
  readonly secret?: string | undefined;
  readonly driver?: SqlDriver | undefined;
  readonly log: Logger;
}): Promise<{ readonly identity: Identity; readonly trust: Trust }> {
  const key = given.identity ?? (await resolveServerKey(given));
  return {
    identity: key,
    trust: { issuer: key.peerId, issuerKey: key, authority: key.peerId, ...given.trust },
  };
}

/**
 * Lets an `auth` say something at start, or refuse the start, before the server opens anything:
 * `devAuth()` does both.
 */
export const announceAuth = (auth: Auth | undefined, log: Logger): void => {
  if (auth !== undefined) authHooks(auth).start?.({ log, production: inProduction() });
};

export interface ServerAuthDeps {
  /** Absent on a server built the earlier way, which signs nothing by itself. */
  readonly auth: Auth | undefined;
  readonly access?: AccessOptions | undefined;
  readonly schema: AccessSchema;
  readonly mesh: Pick<Mesh, "grants" | "engine">;
  /** The key the server signs with: what seals the challenge a device proves itself over. */
  readonly identity: Identity | undefined;
  /** The server's own storage: its database is where it keeps which devices it revoked. */
  readonly storage: { readonly driver?: SqlDriver } | undefined;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
  /** The sync path: where devices connect and ask for their access. */
  readonly path: string;
  /** Joins the server's own node to a partition's room, once rooms are open. */
  readonly join: (room: string) => Promise<void>;
  /** Hangs up on one device in the rooms named, once rooms are open. */
  readonly hangUp: (device: PeerId, rooms: readonly string[]) => Promise<void>;
}

/** What a server derives from `auth`, in the shape a server with none has too. */
export interface ServerAuth {
  readonly access: ServerAccess;
  /** Who is calling a route; absent, the server's own `authenticate` or nobody. */
  readonly caller?: (request: Request) => Promise<Caller | undefined>;
  /** Where a device asks for its access, for a mount to route. */
  readonly address?: string;
  /** The enrolment answer, when a request is for it. */
  readonly take: (request: Request) => Promise<Response> | undefined;
  /**
   * The rooms' door: a signed-in member of the partition, from this server's own origin, whose
   * socket is then served only what its signed access names and is hung up on when that narrows.
   */
  readonly custody: (given: Custody | undefined) => Custody | undefined;
  readonly start: () => Promise<void>;
  readonly stop: () => void;
}

/** A server given no `auth`: it signs nothing, and its rooms are as the app configured them. */
export const NO_AUTH: ServerAuth = {
  access: NO_ACCESS,
  take: () => undefined,
  custody: (given) => given,
  start: () => Promise.resolve(),
  stop: () => undefined,
};

/**
 * Everything a server derives from its one `auth` option: the access it signs and withdraws,
 * who is calling a route, who may open a connection, and the address devices enrol at.
 */
export function openServerAuth(deps: ServerAuthDeps): ServerAuth {
  const { auth, log } = deps;
  if (auth === undefined) return NO_AUTH;
  const lifetime =
    deps.access?.lifetime === undefined
      ? DEFAULT_LIFETIME
      : Temporal.Duration.from(deps.access.lifetime);
  const memory = openMemory(deps.storage?.driver);
  const opened = openAccess({ ...deps, auth, lifetime, memory });
  const self = deps.mesh.engine.peerId;
  const key = deps.identity ?? panic("a server given `auth` signs with a key, and none was found");
  const served = serveAccess({
    auth,
    opened,
    schema: deps.schema,
    self,
    key,
    now: deps.now,
    join: deps.join,
  });
  const address = accessPath(deps.path);
  let stopListening = (): void => undefined;
  return {
    access: opened.access,
    caller: served.caller,
    address,
    take: (request) =>
      request.method === "POST" && new URL(request.url).pathname === address
        ? served.answer(request)
        : undefined,
    custody: (given = {}) => ({
      ...given,
      posture: {
        ...given.posture,
        verifyJoin: served.admitsJoin,
        trust: given.posture?.trust ?? { issuers: [self] },
      },
    }),
    start: async () => {
      const facts = { log, recheck: opened.recheck };
      stopListening = (await authHooks(auth).listen?.(opened.access, facts)) ?? stopListening;
    },
    stop: () => stopListening(),
  };
}
