/**
 * What a server imports.
 *
 * @module
 */
import type {
  Auth,
  AuthUser,
  Router,
  Server as BuiltServer,
  ServerOptions as BuiltOptions,
} from "@syncmesh/procedures";
import type { DeviceApi, Watched } from "@syncmesh/procedures/device";
import type { ServerStatus } from "@syncmesh/procedures/internal";
import type { RelayLimits, RelayRetention } from "@syncmesh/relay";
import type { ColumnsMap, PresenceMap, StandardSchemaV1, UserFields } from "@syncmesh/schema";
import type { PostgresDriver } from "@syncmesh/storage";

import { createServer as buildServer, postgres, sqlite } from "@syncmesh/procedures";
import { serverApi, serverApiAs, serverStatus } from "@syncmesh/procedures/internal";
import { Temporal } from "@syncmesh/temporal";

import type { Database } from "./database.js";

import { resolveDatabase } from "./database.js";

export type { Database } from "./database.js";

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

/** What one connection may send and hold, and how many there may be (plan/api-redesign.md, 5.12). */
export type ServerLimits = Partial<RelayLimits>;

/**
 * How long the server keeps what it has taken in (plan/api-redesign.md, 5.12, 15.1 part 8).
 * Below `history` the rows are the record: a device that was away for longer, and a new one, is
 * sent the rows as they stand and then the events after them. Sealed rooms retain their
 * history. A document update stays in the log until a snapshot covers it, and an oversized
 * snapshot prevents further trimming of its room.
 */
export interface ServerRetention extends Omit<RelayRetention, "keepEventsFor"> {
  /**
   * How long the server keeps events. Default 30 days.
   *
   * @example
   * retention: { history: Temporal.Duration.from({ days: 90 }) }
   */
  readonly history?: Temporal.Duration;
}

/** 30 days: how long a server keeps events when it is told nothing. */
const DEFAULT_HISTORY = Temporal.Duration.from({ days: 30 });

/** A server's retention as its rooms take it: `history` is how long a room keeps its events. */
const roomRetention = ({ history, ...rest }: ServerRetention = {}): RelayRetention => ({
  ...rest,
  keepEventsFor: history ?? DEFAULT_HISTORY,
});

/**
 * What a server is made from (plan/api-redesign.md, 5.4). `auth` is required: a server says who
 * a request is from. `database` is the Drizzle database the app already has, Postgres or SQLite,
 * and it is the server's only store: its log, its rows, what it remembers of answered calls and
 * the files it keeps are all there, and it writes no file of its own. The engine's own options
 * are under the names of section 5.12: `clock`, `limits`, `retention`. When given a database,
 * the server accepts device connections through its rooms and rejects direct `transports`.
 *
 * `address` and `fileStore` are in that table and are not options yet.
 */
export type ServerOptions<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  F = unknown,
> = Omit<
  BuiltOptions<R, C, PC, F>,
  "auth" | "now" | "clockDrift" | "storage" | "idempotency" | "custody" | "limits" | "retention"
> & {
  /** The Drizzle database the app already has: the server's only store. */
  readonly database: Database;
  /**
   * Who a request is from and what they belong to: an adapter for the app's auth library, the
   * two callbacks `{ user, memberships }`, or `devAuth()`.
   */
  readonly auth: Auth<F>;
  readonly clock?: ServerClock;
  readonly limits?: ServerLimits;
  readonly retention?: ServerRetention;
};

/** What `createServer` returns (plan/api-redesign.md, 5.4). */
export type Server<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  F = unknown,
> = Omit<BuiltServer<R, PC>, "api" | "status"> & {
  /**
   * The procedures, run as the server itself. The server works in no one organization, so every
   * call names its own.
   */
  readonly api: DeviceApi<R, "explicit">;
  /**
   * The procedures, run as that user: a webhook, a job or an import writing for somebody. What
   * they belong to is asked of `auth` for every call. The rules are judged for them, and a write
   * is signed by the server and names them, so every device judges it as theirs.
   *
   * @param user Their id and what the schema says is known about a user. The server vouches for
   *   both to every device, so pass what the app itself has checked.
   *
   * @example
   * await server.as({ id: "ada", name: "Ada" }).notes.add({ organizationId, id, body });
   */
  readonly as: (user: AuthUser<F>) => DeviceApi<R, "explicit">;
  /** What the server is doing, and what is stuck. */
  readonly status: Watched<ServerStatus>;
};

/**
 * The app's backend: it holds every partition, runs the `.server()` bodies, answers the `.http`
 * routes and signs what each device may sync.
 *
 * @example
 * const server = await createServer({ schema, procedures, database: db, auth: devAuth() });
 */
export async function createServer<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  S extends StandardSchemaV1 | undefined = undefined,
>(
  options: ServerOptions<R, C, PC, UserFields<S>> & { readonly schema: { readonly user?: S } },
): Promise<Server<R, PC, UserFields<S>>> {
  const { clock, database, retention, ...rest } = options;
  const driver = await resolveDatabase(database);
  // the one store: the log by room and in arrival order, rows read as a batch needs them
  const storage =
    driver.dialect === "postgres"
      ? // SAFETY: the dialect was just read off the driver
        postgres({ driver: driver as PostgresDriver, oneCopy: true })
      : sqlite({ driver, oneCopy: true });
  const given = { ...rest, storage, retention: roomRetention(retention) };
  if (clock?.now !== undefined) Object.assign(given, { now: clock.now });
  if (clock?.drift !== undefined) Object.assign(given, { clockDrift: clock.drift });
  const built = await buildServer<R, C, PC, S>(given);
  // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
  const procedures = options.procedures ?? ({} as R);
  // assigned onto the server it built: its members are the same objects a mount already holds
  return Object.assign(built, {
    api: serverApi(built.$mesh, procedures, built),
    as: (user: AuthUser) => serverApiAs(built.$mesh, procedures, built, user),
    status: serverStatus(built.$mesh),
  });
}
