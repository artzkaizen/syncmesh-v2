import type { RowWrite } from "@syncmesh/engine";
import type { RowKey, TableName } from "@syncmesh/kernel";

import { packRecord, unpackRecord } from "@syncmesh/wire";

import type { SqlDriver, SqlRow } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { turnTakingDriver } from "./sql.js";

/** The rows a server moves, as they stood where they left: kept until they have arrived, and for as long as a late edit may follow. */
export interface MovedRows {
  /** Keeps rows as they stand, before they leave. What an earlier move kept of one is replaced. */
  readonly keep: (move: string, rows: readonly RowWrite[], at: number) => Promise<void>;
  /** The rows of one move; none for one that never began, or was forgotten. */
  readonly rows: (move: string) => Promise<readonly RowWrite[]>;
  /** One row as it stood before its last move. */
  readonly row: (table: TableName, key: RowKey) => Promise<RowWrite | undefined>;
  /** Forgets what was kept before a time, or by one move that came to nothing. */
  readonly forget: (of: { readonly before: number } | { readonly move: string }) => Promise<void>;
}

const readRow = ([table, key, record]: SqlRow): readonly RowWrite[] =>
  record instanceof Uint8Array
    ? [
        {
          // SAFETY: these columns were written from a TableName and a RowKey by `keep`
          table: String(table) as TableName,
          // SAFETY: as above
          key: String(key) as RowKey,
          record: unpackRecord(record).unwrap(),
        },
      ]
    : [];

/** {@link MovedRows} in the server's own database. */
export async function openMovedRows(connection: SqlDriver): Promise<MovedRows> {
  const { placeholder: p, name: dialect } = driverDialect(connection);
  const TABLE = logTable("moved_rows", logPlacement(connection));
  const driver = turnTakingDriver(connection);
  const postgres = connection.dialect === "postgres";
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${TABLE} (tbl TEXT NOT NULL, key TEXT NOT NULL, move TEXT NOT NULL, record ${postgres ? "BYTEA" : "BLOB"} NOT NULL, at ${postgres ? "BIGINT" : "INTEGER"} NOT NULL, PRIMARY KEY (tbl, key))`,
  ])
    await driver.run(sql);
  return {
    keep: async (move, rows, at) => {
      for (const { table, key, record } of rows)
        await driver.run(
          `INSERT INTO ${TABLE} (tbl, key, move, record, at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}) ON CONFLICT (tbl, key) DO UPDATE SET move = excluded.move, record = excluded.record, at = excluded.at`,
          [table, key, move, packRecord(record), at],
        );
    },
    rows: async (move) =>
      (
        await driver.all(`SELECT tbl, key, record FROM ${TABLE} WHERE move = ${p(1)}`, [move])
      ).flatMap(readRow),
    row: async (table, key) =>
      (
        await driver.all(
          `SELECT tbl, key, record FROM ${TABLE} WHERE tbl = ${p(1)} AND key = ${p(2)}`,
          [table, key],
        )
      ).flatMap(readRow)[0],
    forget: (of) =>
      "move" in of
        ? driver.run(`DELETE FROM ${TABLE} WHERE move = ${p(1)}`, [of.move])
        : driver.run(`DELETE FROM ${TABLE} WHERE at < ${p(1)}`, [of.before]),
  };
}
