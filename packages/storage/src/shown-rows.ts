import type { RowRecord } from "@syncmesh/kernel";

import { packRecord, unpackRecord } from "@syncmesh/wire";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { turnTakingDriver } from "./sql.js";

/**
 * What each row of a table whose rows the server hands out one by one was, as it was last handed
 * out: the columns its rule reads and no others, so whoever may no longer have it is found.
 */
export interface ShownRows {
  readonly get: (table: string, key: string) => Promise<RowRecord | undefined>;
  /** Keeps a row as it was handed out; `moved` once it was handed out as something else before. */
  readonly put: (table: string, key: string, row: RowRecord, moved: boolean) => Promise<void>;
  /** Every row that was handed out as something else before, by table and key. */
  readonly moved: () => Promise<
    readonly { readonly table: string; readonly key: string; readonly row: RowRecord }[]
  >;
  readonly drop: (table: string, key: string) => Promise<void>;
}

/** {@link ShownRows} in the server's own database. */
export async function openShownRows(connection: SqlDriver): Promise<ShownRows> {
  const { placeholder: p, name: dialect } = driverDialect(connection);
  const TABLE = logTable("shown_rows", logPlacement(connection));
  const driver = turnTakingDriver(connection);
  const bytes = dialect === "postgres" ? "BYTEA" : "BLOB";
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${TABLE} (tbl TEXT NOT NULL, key TEXT NOT NULL, row ${bytes} NOT NULL, moved INTEGER NOT NULL, PRIMARY KEY (tbl, key))`,
  ])
    await driver.run(sql);
  return {
    get: async (table, key) => {
      const [found] = await driver.all(
        `SELECT row FROM ${TABLE} WHERE tbl = ${p(1)} AND key = ${p(2)}`,
        [table, key],
      );
      const packed = found?.[0];
      return packed instanceof Uint8Array ? unpackRecord(packed).unwrap() : undefined;
    },
    put: (table, key, row, moved) =>
      driver.run(
        `INSERT INTO ${TABLE} (tbl, key, row, moved) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}) ON CONFLICT (tbl, key) DO UPDATE SET row = excluded.row, moved = excluded.moved`,
        [table, key, packRecord(row), moved ? 1 : 0],
      ),
    moved: async () =>
      (await driver.all(`SELECT tbl, key, row FROM ${TABLE} WHERE moved = 1`)).flatMap(
        ([table, key, packed]) =>
          packed instanceof Uint8Array
            ? [{ table: String(table), key: String(key), row: unpackRecord(packed).unwrap() }]
            : [],
      ),
    drop: (table, key) =>
      driver.run(`DELETE FROM ${TABLE} WHERE tbl = ${p(1)} AND key = ${p(2)}`, [table, key]),
  };
}
