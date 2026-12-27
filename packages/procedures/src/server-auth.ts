import type { Mesh, Trust } from "@syncmesh/client";
import type { Logger, Principal } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { Result, panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { AccessSchema } from "./access/choice.js";
import type { AccessOptions, Auth, AuthUser, ServerAccess } from "./auth.js";
import type { ProcedureCall } from "./call.js";
import type { Caller } from "./caller.js";
import type { Custody } from "./custody.js";
import type { openRowGate } from "./gated/gate.js";
import type { SealedKeys } from "./keys/sealed-keys.js";

import { accessPath, serveAccess } from "./access/http.js";
import { serverPrincipal } from "./access/issuing.js";
import { openRevocationKeep } from "./access/revoked.js";
import { openAccess } from "./access/server.js";
import { authHooks } from "./auth.js";
import { ownSealing, type ServerSecret } from "./keys/secret.js";
import { settleServerKeys, type ServerKeys } from "./keys/server-keys.js";
import { openSigner, type Signer } from "./keys/signer.js";
import { anyListening, type Recovery } from "./recovery/recovery.js";
import { configuredSecret, inProduction, resolveServerKey } from "./server-key.js";

/** How long a device's access lasts when the app says nothing (plan/api-redesign.md, 5.4). */
export const DEFAULT_LIFETIME = Temporal.Duration.from({ days: 7 });

/** `server.access` on a server that was given no `auth`: there is nothing it could re-issue from. */
export const NO_ACCESS: ServerAccess = {
  refresh: () =>
    Promise.reject(new Error("this server was built without `auth`, so it signs no access")),
  revoke: () =>
    Promise.resolve(
      Result.err(new Error("this server was built without `auth`, so it signs no access")),
    ),
};

/** What an operator gave the server to sign with, read or asked of their key service. */
const foundSecret = (given: {
  readonly secret?: string | Signer | undefined;
  readonly driver?: SqlDriver | undefined;
  readonly now: () => Temporal.Instant;
}): Promise<ServerSecret | undefined> | ServerSecret | undefined => {
  const { secret, driver, now } = given;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the option is a text or an object, and says which
  return typeof secret === "object"
    ? openSigner(secret, { driver, now: now() })
    : configuredSecret(secret);
};

/**
 * The identity and trust of a server that was given `auth`: the key that signs access, and the one
 * the server writes with, which every device takes corrections and withdrawals from. They are one
 * key until the first is replaced or the server goes back to a backup.
 */
export async function signingTrust(given: {
  readonly identity?: Identity | undefined;
  readonly trust?: Trust | undefined;
  readonly secret?: string | Signer | undefined;
  readonly driver?: SqlDriver | undefined;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
}): Promise<{
  readonly identity: Identity;
  readonly trust: Trust;
  /** Absent on a server handed its key, or with no database to keep which ones it has had. */
  readonly keys?: ServerKeys | undefined;
  /** What the content keys of its sealed partitions are made from. */
  readonly sealing: readonly Uint8Array[];
}> {
  const { identity, driver, trust, now, log } = given;
  const secret = identity === undefined ? await foundSecret(given) : undefined;
  const key = identity ?? secret?.signing ?? (await resolveServerKey({ driver, log }));
  const sealing = secret?.sealing ?? ownSealing(key);
  const single = { issuer: key.peerId, issuerKey: key, authority: key.peerId };
  if (identity !== undefined || driver === undefined)
    return { identity: key, trust: { ...single, ...trust }, sealing };
  const keys = await settleServerKeys({
    secret: secret ?? { signing: key, n: 0, records: [], sealing },
    driver,
    now,
    log,
  });
  return { identity: keys.identity, trust: { ...keys.trust, ...trust }, keys, sealing };
}

/**
 * Lets an `auth` say something at start, or refuse the start, before the server opens anything:
 * `devAuth()` does both.
 */
export const announceAuth = (
  auth: Auth | undefined,
  log: Logger,
  known?: AccessSchema["user"],
): void => {
  if (auth !== undefined) authHooks(auth).start?.({ log, production: inProduction(), known });
};

export interface ServerAuthDeps {
  /** Absent on a server built the earlier way, which signs nothing by itself. */
  readonly auth: Auth | undefined;
  readonly access?: AccessOptions | undefined;
  readonly schema: AccessSchema;
  readonly mesh: Pick<Mesh, "grants" | "engine" | "auth">;
  /** The key the server signs with: what seals the challenge a device proves itself over. */
  readonly identity: Identity | undefined;
  /**
   * The server's own storage. Its database is where the mesh keeps the grants it signed, and
   * so where the server keeps what it revoked: its own connection, or the one its stores hold.
   */
  readonly storage:
    | { readonly driver?: SqlDriver; readonly stores?: { readonly driver: SqlDriver } }
    | undefined;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
  /** Which keys the server has had, on one that finds its own. */
  readonly keys?: ServerKeys | undefined;
  /** The content keys of the sealed partitions, on a server whose schema has any. */
  readonly sealedKeys?: SealedKeys | undefined;
  /** What decides which device is sent which row, where a table leaves that to the server. */
  readonly gate?: Pick<Awaited<ReturnType<typeof openRowGate>>, "admission"> | undefined;
  /** Which organizations the server only listens to, after a restore. */
  readonly recovery?: Pick<Recovery, "listening" | "unsettled"> | undefined;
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
  /** A user the app's own code names, as a caller; absent on a server given no `auth`. */
  readonly callerNamed?: (
    user: AuthUser,
    input?: Parameters<ProcedureCall>[1],
  ) => Promise<ResultType<Caller, Error>>;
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
  /**
   * Has the server's own node hold one partition, so its own code can read and write there: its
   * access names the partition and it is joined to its connections. With none, has it hold its
   * own access at all, which is what its writes in no partition are judged by.
   */
  readonly serve: (partition: string | undefined) => Promise<void>;
}

/** The keys whose signature on somebody's access this server's rooms believe. */
const signers = (self: PeerId, keys: ServerKeys | undefined): readonly PeerId[] =>
  keys === undefined
    ? [self]
    : [keys.trust.issuer ?? self, ...(keys.trust.earlier ?? []).map(({ key }) => key)];

/** What a device is entitled to where the app named no gate of its own: whatever its grant gives it. */
const EVERYTHING = { scope: "access", admits: () => true };

/** A server given no `auth`: it signs nothing, and its rooms are as the app configured them. */
export const NO_AUTH: ServerAuth = {
  access: NO_ACCESS,
  take: () => undefined,
  custody: (given) => given,
  start: () => Promise.resolve(),
  stop: () => undefined,
  serve: () => Promise.resolve(),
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
  const keep = openRevocationKeep(deps.storage?.driver ?? deps.storage?.stores?.driver);
  const acts = (principal: Principal): void =>
    deps.mesh.auth.update({ principal, expiresAt: null, server: true });
  const opened = openAccess({
    ...deps,
    auth,
    lifetime,
    keep,
    acts,
    noted: deps.keys?.issued.note,
    keptOut: deps.recovery?.unsettled,
    waits: (partitions) => anyListening(deps.recovery, partitions),
  });
  const self = deps.mesh.engine.peerId;
  // what the server's own code calls runs as the server itself: the account its own access
  // names, with the most senior role in each partition it serves
  acts(serverPrincipal(deps.schema, deps.mesh.grants.latest(self)?.partitions));
  const key = deps.identity ?? panic("a server given `auth` signs with a key, and none was found");
  const served = serveAccess({
    auth,
    opened,
    schema: deps.schema,
    self,
    key,
    now: deps.now,
    join: deps.join,
    log,
    told: deps.keys?.told,
  });
  const address = accessPath(deps.path);
  let stopListening = (): void => undefined;
  return {
    access: opened.access,
    caller: served.caller,
    callerNamed: served.callerNamed,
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
        trust: given.posture?.trust ?? { issuers: signers(self, deps.keys) },
      },
      admission: {
        tables: [...(given.admission?.tables ?? []), ...(deps.gate?.admission.tables ?? [])],
        // asked once per join, with the device in hand: a grant goes on naming a partition its
        // device's access ended in, so the room would seat it, and this is what turns it away
        entitle: async (ask) => {
          if (opened.withdrawn(ask.peer, ask.room))
            throw new Error(`the server ended this device's access to ${ask.room}`);
          const { entitle } = given.admission ?? deps.gate?.admission ?? {};
          return (await entitle?.(ask)) ?? EVERYTHING;
        },
      },
    }),
    start: async () => {
      const served = deps.keys?.served ?? [];
      if (served.length > 0) await opened.serve(served);
      // the secret these were made from was stolen: what is written from now on has another key
      await opened.renewKeys(deps.sealedKeys?.stale() ?? []);
      deps.recovery?.unsettled.follow(opened.facts);
      const facts = { log, recheck: opened.recheck };
      stopListening = (await authHooks(auth).listen?.(opened.access, facts)) ?? stopListening;
    },
    stop: () => stopListening(),
    serve: async (partition) => {
      // in no partition there is no connection to join: its own access is all the server needs
      await opened.serve(partition === undefined ? [] : [partition]);
      if (partition !== undefined) await deps.join(partition);
    },
  };
}
