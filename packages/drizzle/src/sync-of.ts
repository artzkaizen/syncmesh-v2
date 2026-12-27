import type { PeerId } from "@syncmesh/kernel";
import type { SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

import { relationId } from "@syncmesh/schema";
import { ROW_SYNC_NOUN, rowOperationIdSql, rowSyncStateSql } from "@syncmesh/storage";
import { getColumns, getTableName, sql } from "drizzle-orm";

import { tableIdentity } from "./tree.js";

/**
 * Where this row's own write got to, as a column the handler selects (book ch. 10).
 *
 * In a query handler, `self` is the current device's peer ID, `db` is the scoped
 * database and `products` is the application's Drizzle table. Selecting
 * `sync: rowSyncState(self, products)` adds the delivery state to each result row.
 */
export type SyncState = "local" | "delivered" | "remote";

/** The table's own columns, for spreading beside a selected `rowSyncState`. */
export const columns = <T extends PgTable | SQLiteTable>(table: T) => getColumns(table);

function replicated(table: PgTable | SQLiteTable) {
  const name = tableIdentity(table);
  const dot = name.indexOf(".");
  return dot < 0 ? name : relationId(name.slice(0, dot), name.slice(dot + 1));
}

export function rowSyncState(
  self: PeerId,
  table: PgTable | SQLiteTable,
  dialect: "sqlite" | "postgres" = "sqlite",
): SQL<SyncState | null> {
  const name = getTableName(table);
  const primary = tablePrimaryKey(table);
  const correlated = sql.raw(
    rowSyncStateSql(self, replicated(table), `${quoteIdent(name)}.${quoteIdent(primary)}`, dialect),
  );
  // SAFETY: the CASE has three arms and every one of them is a SyncState; a row the table has no
  // sync entry for yields NULL, which is why the column is nullable rather than total
  return correlated as SQL<SyncState | null>;
}

/** The name the row-sync subquery correlates on; a query that selects `rowSyncState` names this table. */
/**
 * What a live query looks for to decide whether a query selected a `rowSyncState` column — the part of
 * the name both dialects share, because it is `syncmesh_row_sync` on a device and
 * `syncmesh.row_sync` on Postgres and this has to recognise either.
 */
export const ROW_SYNC_TABLE = ROW_SYNC_NOUN;

/**
 * The row's pending operation id — the join key into `$operations` (book ch. 10), where the
 * receipts, the blockers and any correction's reason live.
 *
 * Select `op: rowOperationId(products)` alongside the columns of the application's
 * Drizzle table `products`. Pass a non-null `op` to the client's `$operations.get`
 * to read the operation record.
 *
 * There is deliberately no `correctionOf` beside it. A correction's *why* matters to the author
 * of the displaced write and renders on their operation record; to a reader who never wrote the
 * old value, the corrected value is simply the value. Where the why must be public forever, it
 * is data — a column, or an audit row the correction also writes.
 */
export function rowOperationId(
  table: PgTable | SQLiteTable,
  dialect: "sqlite" | "postgres" = "sqlite",
): SQL<string | null> {
  const name = getTableName(table);
  // the ledger is durable, so it lives in the log — spelled the same on both dialects:
  // a schema on Postgres, an attached database on SQLite (RFC-0022)
  const ledger = "syncmesh.operations";
  const correlated = sql.raw(
    rowOperationIdSql(
      replicated(table),
      `${quoteIdent(name)}.${quoteIdent(tablePrimaryKey(table))}`,
      ledger,
      dialect,
    ),
  );
  // SAFETY: the subquery selects the ledger's own text id, or NULL where the row has no record —
  // a peer's write, or one made before this device kept a ledger
  return correlated as SQL<string | null>;
}

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/**
 * The column the sync state is keyed by. Drizzle names a primary key on the column itself, so
 * this reads it back rather than being told — the handler already named the table, and naming
 * its key again is the string coordinate this whole column exists to delete.
 */
function tablePrimaryKey(table: PgTable | SQLiteTable): string {
  for (const [, column] of Object.entries(getColumns(table))) {
    if (column.primary) return column.name;
  }
  return "id";
}
