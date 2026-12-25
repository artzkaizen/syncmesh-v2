import type { OwnedRun } from "@syncmesh/postgres";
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
import type {
  OutsideStore,
  ServerOperations,
  ServerStatus,
  Watch,
} from "@syncmesh/procedures/internal";
import type { BunWebSocketHandlers, RelayLimits, RelayRetention } from "@syncmesh/relay";
import type { ColumnsMap, PresenceMap, StandardSchemaV1, UserFields } from "@syncmesh/schema";
import type { PostgresDriver } from "@syncmesh/storage";

import { createLogger } from "@syncmesh/engine";
import { createServer as buildServer, postgres, sqlite } from "@syncmesh/procedures";
import {
  adoptRows,
  announceAuth,
  createWatches,
  followSqlWrites,
  operatedServer,
  operator,
  resolveFace,
  serverApi,
  serverApiAs,
  serverOperations,
  serverStatus,
  sqlWriteGuard,
} from "@syncmesh/procedures/internal";
import { Temporal } from "@syncmesh/temporal";

import type { Database } from "./database.js";
import type { TurnTiming } from "./processes/tenure.js";

import { locateDatabase, resolveDatabase } from "./database.js";
import { createLock, parseAddress } from "./processes/locks.js";
import { assertLongLived } from "./processes/long-lived.js";
import { openSeveral } from "./processes/several.js";
import { createOperateDoor } from "./remote/door.js";
import { openTokens } from "./remote/tokens.js";

export type { Database } from "./database.js";

export { connectServer } from "./remote/connect.js";
export type { ConnectOptions, ConnectedServer } from "./remote/connect.js";
export { devAuth, signer } from "@syncmesh/procedures";
export type { Signer } from "@syncmesh/procedures";
export type {
  AccessOptions,
  Auth,
  AuthCallbacks,
  AuthUser,
  ServerAccess,
  ServerHandlers,
} from "@syncmesh/procedures";
export type { ServerStatus, StuckEvent, WatchedChange } from "@syncmesh/procedures/internal";

/** The server's clock: what time it is, and how far ahead of it another device's may run. */
export interface ServerClock {
  /** What time it is; the platform's clock when absent. */
  readonly now?: () => Temporal.Instant;
  /** How far ahead of this clock a device's stamp may run and still be taken. Default five minutes. */
  readonly drift?: Temporal.Duration;
}

/** What one connection may send and hold, and how many there may be (plan/api-redesign.md, 5.12). */
export interface ServerLimits extends Partial<RelayLimits> {
  /** The largest file taken, in bytes, whatever its column says. 100 MB where nothing is said. */
  readonly file?: number;
  readonly files?: {
    /** How many bytes of files one organization may keep, everything within it included. */
    readonly perOrganization?: number;
  };
}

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

/** How a server's processes keep track of which of them runs sync. */
const TIMING = {
  beat: Temporal.Duration.from({ seconds: 2 }),
  look: Temporal.Duration.from({ milliseconds: 200 }),
  // on Postgres it is how long the database waits before it ends a silent session, and the lock with it
  trusted: Temporal.Duration.from({ seconds: 10 }),
  // long enough for a hand-over from a process that is gone without a word
  patience: Temporal.Duration.from({ seconds: 20 }),
} satisfies TurnTiming;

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
 */
export type ServerOptions<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  F = unknown,
> = Omit<
  BuiltOptions<R, C, PC, F>,
  | "auth"
  | "now"
  | "clockDrift"
  | "storage"
  | "idempotency"
  | "custody"
  | "limits"
  | "retention"
  | "files"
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
  /**
   * Where the files that rows name are kept: any files-sdk adapter. Absent, they are in
   * `database`, beside the rows.
   *
   * @example
   * fileStore: s3({ bucket: "files" }) // files-sdk/s3
   */
  readonly fileStore?: OutsideStore;
  /**
   * Where the other processes of this server can reach this one, as a URL. Needed with more than
   * one process on one Postgres database: every one is started with the same code and its own
   * address. One runs sync, and the others pass it their requests and connections. When it stops,
   * another takes over.
   *
   * @example
   * address: process.env.INTERNAL_URL // "http://10.0.0.4:3000"
   */
  readonly address?: string | undefined;
  /**
   * A direct URL to the same Postgres database, for the lock that says which process runs sync.
   * Needed where `database` goes through a transaction pooler, on which no lock can hold.
   */
  readonly connection?: string | undefined;
};

/** What `createServer` returns (plan/api-redesign.md, 5.4). */
export type Server<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  F = unknown,
  C extends ColumnsMap = ColumnsMap,
> = Omit<BuiltServer<R, PC>, "api" | "status" | "watch" | "websocket"> & {
  /** Bun's socket callbacks, for a mount on Bun that does not hand them over itself. */
  readonly websocket: BunWebSocketHandlers;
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
  /** Runs a function for each row change the server takes in, in every partition. */
  readonly watch: Watch;
} & ServerOperations<C, F>;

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
): Promise<Server<R, PC, UserFields<S>, C>> {
  const { address, auth, clock, connection, database, fileStore, limits, retention, ...rest } =
    options;
  assertLongLived();
  // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
  const procedures = options.procedures ?? ({} as R);
  // refused before anything opens, in every process: a face that cannot be served, a sign-in
  // that may not run here, an address nobody could reach
  const face = resolveFace(options);
  const reached = parseAddress(address);
  const log = createLogger(options.log);
  // SAFETY: the hooks read nothing of a user, whatever fields the schema gives one
  const signIn = auth as Auth;
  announceAuth(signIn, log, options.schema.user);
  const { file, files, ...connections } = limits ?? {};
  const given = {
    ...rest,
    limits: connections,
    retention: roomRetention(retention),
    files: { fileStore, file, perOrganization: files?.perOrganization },
  };
  if (clock?.now !== undefined) Object.assign(given, { now: clock.now });
  if (clock?.drift !== undefined) Object.assign(given, { clockDrift: clock.drift });

  const watches = createWatches();
  /** The server itself, opened from the database as one run of its owner. */
  const open = async (run: OwnedRun, runAuth: Auth) => {
    const driver = await resolveDatabase(database, run);
    const strict = sqlWriteGuard(options.schema);
    // the one store: the log by room and in arrival order, rows read as a batch needs them
    const storage =
      driver.dialect === "postgres"
        ? // SAFETY: the dialect was just read off the driver
          postgres({ driver: driver as PostgresDriver, oneCopy: true, strict })
        : sqlite({ driver, oneCopy: true, strict });
    const built = await buildServer<R, C, PC, S>({
      ...given,
      // SAFETY: the app's own sign-in, which answers with the schema's user, as one run is given it
      auth: runAuth as Auth<UserFields<S>>,
      storage,
    });
    const opened = operatedServer(built, {
      schema: options.schema,
      driver,
      log,
      now: clock?.now ?? (() => Temporal.Now.instant()),
    });
    const operated = opened.server;
    const operate = operator(operated);
    const { recovery } = built["~lent"];
    const status = serverStatus(built.$mesh, recovery);
    // before anybody is answered: a write to a row nothing has a record of would lose the rest of it
    await adoptRows(operated);
    await opened.open();
    const stopFollowing = await followSqlWrites(operated);
    const letGo = await watches.attach({
      mesh: built.$mesh,
      driver,
      log,
      files: built.files,
      recovery,
    });
    const asked = createOperateDoor({
      path: built.path,
      tokens: openTokens(driver),
      operate,
      status: status.get,
      log,
    });
    const { handler, fetch } = built;
    const stop = built.close;
    const close = async (): Promise<void> => {
      letGo();
      stopFollowing();
      opened.close();
      await stop();
    };
    // assigned onto the server it built: its members are the same objects a mount already holds
    return Object.assign(built, {
      close,
      api: serverApi(built.$mesh, procedures, built),
      as: (user: AuthUser) => serverApiAs(built.$mesh, procedures, built, user),
      status,
      operate,
      handler: async (request: Request) => (await asked(request)) ?? handler(request),
      fetch: async (...given: Parameters<typeof fetch>) =>
        (await asked(given[0])) ?? fetch(...given),
    });
  };
  const where = await locateDatabase(database, connection);
  const data = await resolveDatabase(database);
  const timing =
    "postgres" in where
      ? { ...TIMING, trusted: (await import("@syncmesh/postgres")).SILENT_AFTER }
      : TIMING;
  const server = await openSeveral({
    face,
    schema: options.schema,
    procedures,
    auth: signIn,
    address: reached,
    files: options.schema.entries.some((entry) => entry.files !== undefined),
    lock: createLock(where, { connection: connection !== undefined, data, log }),
    release: "postgres" in where ? where.postgres.close : () => Promise.resolve(),
    open,
    maxBacklogBytes: options.limits?.maxBacklogBytes,
    timing,
    log,
  });
  // SAFETY: every member `Server` names is put on it here: the ones every process answers, and
  // the running server's own, read off it by name
  const held = {
    watch: watches.watch,
    ...serverOperations<C, UserFields<S>>(options.schema, server.operate),
  } as Server<R, PC, UserFields<S>, C>;
  return Object.defineProperties(held, Object.getOwnPropertyDescriptors(server));
}
