import type { BunSqlClient, PostgresClient } from "@syncmesh/postgres";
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

const has = (client: object, ...names: readonly string[]): boolean =>
  names.every((name) => name in client);

const isPostgresJs = (client: object): client is PostgresClient =>
  typeof client === "function" && has(client, "unsafe", "begin", "listen", "types");

const isBunSql = (client: object): client is BunSqlClient =>
  typeof client === "function" && has(client, "unsafe", "begin", "close");

const isBunSqlite = (client: object): client is BunSqliteClient =>
  typeof client !== "function" && has(client, "filename", "query", "run", "prepare");
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters */

const UNKNOWN_DATABASE =
  "createServer's `database` is a Drizzle database over a client this build knows: Bun's SQL or postgres.js for Postgres (drizzle-orm/bun-sql, drizzle-orm/postgres-js), or bun:sqlite for SQLite (drizzle-orm/bun-sqlite). Pass the value `drizzle(…)` returned";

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
 * @throws {Panic} When the database is over a client this build has no driver for.
 */
export async function resolveDatabase(database: Database): Promise<SqlDriver> {
  const client = database.$client;
  if (isPostgresJs(client))
    return borrowed((await import("@syncmesh/postgres")).postgresDriver(client));
  if (isBunSql(client)) return borrowed((await import("@syncmesh/postgres")).bunSqlDriver(client));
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
  return panic(UNKNOWN_DATABASE);
}
