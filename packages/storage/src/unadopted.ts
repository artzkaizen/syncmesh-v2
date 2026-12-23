import type { StoreFailure } from "@syncmesh/engine";
import type { Change, PartitionKey } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { Table } from "@syncmesh/schema";

import { parsePartitionKey } from "@syncmesh/kernel";

import type { SqlDriver } from "./driver.js";

import { netChange } from "./capture.js";
import { driverDialect } from "./dialect.js";
import {
  columnSql,
  literal,
  partitionPlace,
  pgRelation,
  quote,
  tableColumns,
} from "./identifiers.js";
import { stateTable } from "./namespace.js";
import { attempt } from "./sql.js";
import { netOfWrites } from "./sweep-net.js";

/** One row the app's table holds and no event has ever carried, as the insert that carries it. */
export interface UnadoptedRow {
  readonly key: string;
  /** Where its own columns say it is; absent where one of them is empty. */
  readonly partition: PartitionKey | undefined;
  readonly change: Change;
}

/** The rows of the app's tables that were there before syncmesh, or arrived past it. */
export interface Unadopted {
  /** How many a table holds; how many of them name no partition. */
  readonly count: (
    table: Table,
  ) => Promise<Result<{ readonly rows: number; readonly unplaced: number }, StoreFailure>>;
  /** The next of them that name a partition, by key. */
  readonly next: (
    table: Table,
    limit: number,
  ) => Promise<Result<readonly UnadoptedRow[], StoreFailure>>;
}

/** Reads what a server's database holds in its synced tables with no record beside it. */
export function openUnadopted(driver: SqlDriver): Unadopted {
  const postgres = driver.dialect === "postgres";
  const { capture } = driverDialect(driver);
  const kept = postgres ? "syncmesh.state_rows" : stateTable("state_rows");
  const source = (table: Table) => {
    const named = table.columnNames[table.primaryKey];
    // a schema's table always has its key among its columns
    const pk = named === undefined ? `"id"` : columnSql(table, named);
    const key = postgres ? `t.${pk}::text` : `t.${pk}`;
    const placed = partitionPlace(table)?.key("t") ?? "NULL";
    const from = `${postgres ? pgRelation(table) : quote(table.name)} t WHERE NOT EXISTS (SELECT 1 FROM ${kept} s WHERE s.tbl = ${literal(table.name)} AND s.key = ${key})`;
    return { pk, key, placed, from };
  };
  return {
    count: (table) =>
      attempt("the rows no event has carried could not be counted", async () => {
        const { from, placed } = source(table);
        const [row] = await driver.all(
          `SELECT COUNT(*), SUM(CASE WHEN ${placed} IS NULL THEN 1 ELSE 0 END) FROM ${from}`,
        );
        const own = table.partitionColumn !== false;
        return { rows: Number(row?.[0] ?? 0), unplaced: own ? Number(row?.[1] ?? 0) : 0 };
      }),
    next: (table, limit) =>
      attempt("the rows no event has carried could not be read", async () => {
        const { from, placed, key, pk } = source(table);
        const own = table.partitionColumn !== false;
        const image = capture.image(tableColumns(table), "t");
        const rows = await driver.all(
          `SELECT ${key}, ${placed}, ${image} FROM ${from}${own ? ` AND ${placed} IS NOT NULL` : ""} ORDER BY t.${pk} LIMIT ${limit}`,
        );
        const places = new Map(rows.map(([id, place]) => [String(id), place]));
        const logged = rows.map(([id = null, , after = null]) => [
          table.name,
          id,
          "insert",
          null,
          after,
        ]);
        return netOfWrites(new Map([[String(table.name), table]]), logged).flatMap((net) => {
          const change = netChange(net);
          if (change === undefined) return [];
          const place = places.get(String(net.key)) ?? null;
          const partition =
            place === null ? undefined : parsePartitionKey(String(place)).unwrapOr(undefined);
          return [{ key: String(net.key), partition, change }];
        });
      }),
  };
}
