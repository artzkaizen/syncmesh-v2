import type { DurableSqlStorage } from "@syncmesh/cloudflare-do";
import type {
  AskOne,
  BunSqlClient,
  HeldConnection,
  OwnedRun,
  PostgresClient,
} from "@syncmesh/postgres";
import type { SqlDriver, SqlRow } from "@syncmesh/storage";

import { panic } from "@syncmesh/result";

/**
 * A Drizzle database, as far as a server looks at one: the client it was made over, which is
 * what the server's own statements run on beside the app's.
 *
 * @example
 * const db = drizzle({ client: new SQL(process.env.DATABASE_URL) }); // drizzle-orm/bun-sql
 * const server = await createServer({ schema, procedures, database: db, auth });
 */
export interface Database {
  readonly $client: object;
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters -- the boundary with a database client this package does not name: which client it is can only be read off its shape, and each branch below is that reading */
/** What this module reads of Bun's built-in SQLite database: `new Database(path)` from `bun:sqlite`. */
interface BunSqliteClient {
  readonly filename: string;
  run(sql: string, params?: unknown[]): unknown;
  query(sql: string): { values(...params: unknown[]): unknown };
}

/** What this module reads of a Durable Object's storage, which `drizzle(ctx.storage)` is over. */
interface DurableStorage {
  readonly sql: DurableSqlStorage;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

const has = (client: object, ...names: readonly string[]): boolean =>
  names.every((name) => name in client);

const isPostgresJs = (client: object): client is PostgresClient =>
  typeof client === "function" && has(client, "unsafe", "begin", "listen", "types");

const isBunSql = (client: object): client is BunSqlClient =>
  typeof client === "function" && has(client, "unsafe", "begin", "close");

const isBunSqlite = (client: object): client is BunSqliteClient =>
  typeof client !== "function" && has(client, "filename", "query", "run", "prepare");

const isDurable = (client: object): client is DurableStorage =>
  typeof client !== "function" && has(client, "sql", "transactionSync", "transaction");
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters */

const UNKNOWN_DATABASE =
  "createServer's `database` is a Drizzle database over a client this build knows: Bun's SQL or postgres.js for Postgres (drizzle-orm/bun-sql, drizzle-orm/postgres-js), bun:sqlite for SQLite (drizzle-orm/bun-sqlite), or the storage of a Durable Object (drizzle-orm/durable-sqlite). Pass the value `drizzle(…)` returned";

/** The app's connection stays the app's to close: the server closes nothing it was handed. */
const borrowed = <D extends SqlDriver>(driver: D): D => ({
  ...driver,
  close: () => Promise.resolve(),
});

/**
 * The connection a server's statements run on, read off the Drizzle database the app handed it.
 * On SQLite the server's log lives in the same file as the app's tables, under a `syncmesh_`
 * prefix: one database, one file, the app's.
 *
 * @param run The run of the owner process these writes belong to: on Postgres, every write is
 *   checked against it. On SQLite the lock on the file is enough (see `sqliteLock`).
 * @throws {Panic} When the database is over a client this build has no driver for.
 */
export async function resolveDatabase(database: Database, run?: OwnedRun): Promise<SqlDriver> {
  const client = database.$client;
  if (isPostgresJs(client))
    return borrowed((await import("@syncmesh/postgres")).postgresDriver(client, run));
  if (isBunSql(client))
    return borrowed((await import("@syncmesh/postgres")).bunSqlDriver(client, run));
  if (isBunSqlite(client)) {
    const { sqliteDriver } = await import("@syncmesh/storage");
    const driver = sqliteDriver({
      exec: (sql) => void client.run(sql),
      run: (sql, params) => void client.run(sql, [...params]),
      // SAFETY: SQLite hands back text, integers, reals, blobs and NULL: exactly SqlValue
      all: (sql, params) => client.query(sql).values(...params) as readonly SqlRow[],
      close: () => undefined,
    });
    return { ...driver, log: "inline" };
  }
  if (isDurable(client)) {
    const { doSqliteDriver } = await import("@syncmesh/cloudflare-do");
    // the object refuses `BEGIN` and offers this in its place
    return {
      ...doSqliteDriver(client.sql),
      transaction: (fn) => client.transaction(fn),
    };
  }
  return panic(UNKNOWN_DATABASE);
}

/** What the lock needs of a Postgres client: one connection held, and a transaction on another. */
export interface PostgresSessions {
  readonly hold: () => Promise<HeldConnection>;
  readonly within: <T>(fn: (tx: AskOne) => Promise<T>) => Promise<T>;
  /** How many connections the pool may open, where the client says. */
  readonly max: number | undefined;
  /** Closes what was opened for this; a client the app handed over stays open. */
  readonly close: () => Promise<void>;
}

/** Where a server's database is: a Postgres pool, or one SQLite file. */
export type Whereabouts = { readonly postgres: PostgresSessions } | { readonly file: string };

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the boundary with a client's own options, whose shape is its library's */
const poolSize = (client: PostgresClient | BunSqlClient): number | undefined => {
  const { options } = client as { readonly options?: { readonly max?: unknown } };
  return typeof options?.max === "number" ? options.max : undefined;
};
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

const sessions = async (
  client: PostgresClient | BunSqlClient,
  close: () => Promise<void>,
): Promise<PostgresSessions> => {
  const { bunSqlDriver, holdBunSqlConnection, holdPostgresConnection, postgresDriver } =
    await import("@syncmesh/postgres");
  const js = isPostgresJs(client);
  const driver = js ? postgresDriver(client) : bunSqlDriver(client);
  const { transaction } = driver;
  return {
    hold: () => (js ? holdPostgresConnection(client) : holdBunSqlConnection(client)),
    within: (fn) =>
      transaction === undefined
        ? panic("a Postgres client runs transactions")
        : transaction(() => fn((sql, params) => driver.all(sql, params))),
    max: poolSize(client),
    close,
  };
};

/** A client over `connection`, for the lock alone. */
const openConnection = async (url: string): Promise<PostgresSessions> => {
  const { openDirect } = await import("@syncmesh/postgres");
  const client = await openDirect(url);
  return sessions(client, async () => {
    await ("end" in client ? client.end?.() : undefined);
  });
};

/**
 * Where the server's database is, as the lock on it needs to know.
 *
 * @param connection A direct URL to the same Postgres database, where `database` goes through a
 *   transaction pooler.
 * @throws {Panic} For a client this build has no driver for, or a `connection` that names nothing.
 */
export async function locateDatabase(
  database: Database,
  connection?: string,
): Promise<Whereabouts> {
  const client = database.$client;
  if (isBunSqlite(client)) {
    if (connection !== undefined)
      panic("`connection` is a URL to a Postgres database, and this server's `database` is SQLite");
    return { file: client.filename };
  }
  // the platform runs one of an object at a time, so there is nobody to keep out: no file to lock
  if (isDurable(client)) return { file: "" };
  if (!isPostgresJs(client) && !isBunSql(client)) return panic(UNKNOWN_DATABASE);
  return {
    postgres:
      connection === undefined
        ? await sessions(client, () => Promise.resolve())
        : await openConnection(connection),
  };
}
