/**
 * What a server imports.
 *
 * @module
 */
import type {
  Auth,
  Custody,
  Router,
  Server as BuiltServer,
  ServerOptions as BuiltOptions,
} from "@syncmesh/procedures";
import type { DeviceApi, Watched } from "@syncmesh/procedures/device";
import type { ServerStatus } from "@syncmesh/procedures/internal";
import type { ColumnsMap, PresenceMap, StandardSchemaV1, UserFields } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";

import { createServer as buildServer } from "@syncmesh/procedures";
import { serverApi, serverStatus } from "@syncmesh/procedures/internal";

export { devAuth } from "@syncmesh/procedures";
export type {
  AccessOptions,
  Auth,
  AuthCallbacks,
  AuthUser,
  ServerAccess,
  ServerHandlers,
} from "@syncmesh/procedures";
export type { ServerStatus, StuckEvent } from "@syncmesh/procedures/internal";

/** The server's clock: what time it is, and how far ahead of it another device's may run. */
export interface ServerClock {
  /** What time it is; the platform's clock when absent. */
  readonly now?: () => Temporal.Instant;
  /** How far ahead of this clock a device's stamp may run and still be taken. Default five minutes. */
  readonly drift?: Temporal.Duration;
}

/**
 * What a server is made from (plan/api-redesign.md, 5.4). `auth` is required: a server says who
 * a request is from. The engine's own options are under the names of section 5.12: `clock`,
 * `limits`, `retention`.
 *
 * `database`, `address` and `fileStore` are in that table and are not options yet; until the
 * server keeps one copy it is still told where its storage and its connections' logs are.
 */
export type ServerOptions<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  F = unknown,
> = Omit<BuiltOptions<R, C, PC, F>, "auth" | "now" | "clockDrift"> & {
  /**
   * Who a request is from and what they belong to: an adapter for the app's auth library, the
   * two callbacks `{ user, memberships }`, or `devAuth()`.
   */
  readonly auth: Auth<F>;
  readonly clock?: ServerClock;
  /** What one connection may send and hold, and how many there may be. */
  readonly limits?: Custody["limits"];
  /** How long the server keeps what it has taken in servable to a device that was away. */
  readonly retention?: Custody["retention"];
};

/** What `createServer` returns (plan/api-redesign.md, 5.4). */
export type Server<R extends Router, PC extends PresenceMap = Record<string, never>> = Omit<
  BuiltServer<R, PC>,
  "api" | "status"
> & {
  /**
   * The procedures, run as the server itself. The server works in no one organization, so every
   * call names its own.
   */
  readonly api: DeviceApi<R, "explicit">;
  /** What the server is doing, and what is stuck. */
  readonly status: Watched<ServerStatus>;
};

/**
 * The app's backend: it holds every partition, runs the `.server()` bodies, answers the `.http`
 * routes and signs what each device may sync.
 *
 * @example
 * const server = await createServer({ schema, procedures, storage, auth: devAuth() });
 */
export async function createServer<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  S extends StandardSchemaV1 | undefined = undefined,
>(
  options: ServerOptions<R, C, PC, UserFields<S>> & { readonly schema: { readonly user?: S } },
): Promise<Server<R, PC>> {
  const { clock, limits, retention, ...rest } = options;
  const given = { ...rest };
  if (clock?.now !== undefined) Object.assign(given, { now: clock.now });
  if (clock?.drift !== undefined) Object.assign(given, { clockDrift: clock.drift });
  const rooms = { ...rest.custody };
  if (limits !== undefined) Object.assign(rooms, { limits });
  if (retention !== undefined) Object.assign(rooms, { retention });
  if (limits !== undefined || retention !== undefined) Object.assign(given, { custody: rooms });
  const built = await buildServer<R, C, PC, S>(given);
  // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
  const procedures = options.procedures ?? ({} as R);
  // assigned onto the server it built: its members are the same objects a mount already holds
  return Object.assign(built, {
    api: serverApi(built.$mesh, procedures, built),
    status: serverStatus(built.$mesh),
  });
}
