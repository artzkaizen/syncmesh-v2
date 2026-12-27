import type {
  PgAsyncInsertHKT,
  PgInsertBuilder,
  PgInsertValue,
  PgTable,
} from "drizzle-orm/pg-core";
import type { PgRemoteQueryResultHKT } from "drizzle-orm/pg-proxy";
import type {
  SQLiteAsyncInsertBuilder,
  SQLiteInsertValue,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import type { SqliteRemoteResult } from "drizzle-orm/sqlite-proxy";

import type { PostgresMeshDb } from "./postgres.js";
import type { SqliteMeshDb } from "./sqlite.js";

/**
 * One of the app's tables and the key of its column that holds its partition's id, which
 * syncmesh fills on insert. A schema's tables are a union of these.
 */
export type FilledColumn = readonly [table: object, key: string];

/** The key syncmesh fills in `T`, out of a schema's {@link FilledColumn}s; `never` for a table it fills nothing in. */
type FilledKey<T, F> = F extends readonly [infer Table, infer Key]
  ? T extends Table
    ? Key
    : never
  : never;

/** An insert's row with the filled column optional: the app never sets it. */
type Unfilled<V, K> = [K & keyof V] extends [never]
  ? V
  : Omit<V, K & keyof V> & Partial<Pick<V, K & keyof V>>;

/** The verbs that read and write the same way on Postgres and on a device's SQLite. */
type Verbs = "select" | "selectDistinct" | "update" | "delete" | "with" | "$with" | "$count";

type PostgresInsert<T extends PgTable> = PgInsertBuilder<
  T,
  PgRemoteQueryResultHKT,
  false,
  PgAsyncInsertHKT
>;
type SqliteInsert<T extends SQLiteTable> = SQLiteAsyncInsertBuilder<T, "async", SqliteRemoteResult>;

/**
 * `db` in a body written against the app's `pgTable`s. It is Drizzle for Postgres, limited to
 * the verbs a device's SQLite runs the same way, and an insert leaves out the column that holds
 * the partition's id.
 */
export type PostgresHandlerDb<F extends FilledColumn = never> = Pick<PostgresMeshDb, Verbs> & {
  readonly insert: <T extends PgTable>(
    into: T,
  ) => Omit<PostgresInsert<T>, "values"> & {
    values(
      row: Unfilled<PgInsertValue<T>, FilledKey<T, F>>,
    ): ReturnType<PostgresInsert<T>["values"]>;
    values(
      rows: Unfilled<PgInsertValue<T>, FilledKey<T, F>>[],
    ): ReturnType<PostgresInsert<T>["values"]>;
  };
};

/** `db` in a body written against `sqliteTable`s: the same verbs, over Drizzle for SQLite. */
export type SqliteHandlerDb<F extends FilledColumn = never> = Pick<SqliteMeshDb, Verbs> & {
  readonly insert: <T extends SQLiteTable>(
    into: T,
  ) => Omit<SqliteInsert<T>, "values"> & {
    values(
      row: Unfilled<SQLiteInsertValue<T>, FilledKey<T, F>>,
    ): ReturnType<SqliteInsert<T>["values"]>;
    values(
      rows: Unfilled<SQLiteInsertValue<T>, FilledKey<T, F>>[],
    ): ReturnType<SqliteInsert<T>["values"]>;
  };
};

/**
 * One `db` type for both databases: the dialect is the one the app's tables are declared in,
 * and the same body runs on the server's Postgres and on a device's SQLite.
 *
 * @typeParam Tables the app's Drizzle tables, as a union
 * @typeParam F each table with the key of its filled column
 */
export type HandlerDb<Tables, F extends FilledColumn = never> = [Tables] extends [SqliteDeclared]
  ? SqliteHandlerDb<F>
  : PostgresHandlerDb<F>;

/**
 * A table declared with `sqliteTable`, told by the dialect Drizzle writes into its type: a
 * `pgTable` has every member a `SQLiteTable` has, so the classes alone do not tell them apart.
 */
interface SqliteDeclared {
  readonly _: { readonly dialect: "sqlite" };
}
