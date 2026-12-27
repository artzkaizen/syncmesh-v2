import type { StoreFailure } from "@syncmesh/engine";
import type { CellValue, PartitionKey } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { SchemaEntry, Table } from "@syncmesh/schema";

import { partitionId, partitionKind } from "@syncmesh/kernel";
import { NO_ROLES } from "@syncmesh/policy";

import type { SqlDriver } from "./driver.js";

import { netChange } from "./capture.js";
import { driverDialect } from "./dialect.js";
import { pgRelation, quote, tableColumns } from "./identifiers.js";
import { partitionPlace } from "./partition-place.js";
import { compileField } from "./read-filter.js";
import { rowKeySql } from "./row-key.js";
import { attempt } from "./sql.js";
import { netOfWrites } from "./sweep-net.js";

/** One of the app's rows as it stands: its columns by key, and the partition it is in. */
export interface StandingRow {
  readonly key: string;
  readonly partition: string | undefined;
  readonly row: Readonly<Record<string, CellValue>>;
}

/** A filter with its params, each written as the driver's dialect writes one. */
const placed = (driver: SqlDriver, sql: string): string => {
  let at = 0;
  return driver.dialect === "postgres" ? sql.replaceAll("?", () => `$${String((at += 1))}`) : sql;
};

const everything = { sql: "1 = 1", params: [] };

/** What of a table is somebody's, or is in a partition or one within it, as a filter over its rows. */
const filter = (
  driver: SqlDriver,
  { table, userData, partition: kind }: SchemaEntry,
  about: { readonly user: string } | { readonly partition: PartitionKey },
) => {
  const key = partitionPlace(table, { dialect: driver.dialect ?? "sqlite" })?.key();
  if ("partition" in about) {
    if (key === undefined) return { sql: "1 = 0", params: [] };
    if (partitionKind(about.partition) === kind)
      return { sql: `${key} = ?`, params: [String(about.partition)] };
    const prefix = `${kind}:${partitionId(about.partition)}/`;
    return { sql: `substr(${key}, 1, ${String(prefix.length)}) = ?`, params: [prefix] };
  }
  if (kind === "user" && key !== undefined)
    return { sql: `${key} = ?`, params: [`user:${about.user}`] };
  if (userData === undefined) return everything;
  const { dialect } = driver;
  return compileField(
    table,
    NO_ROLES,
    userData.where,
    { account: about.user, claims: {} },
    dialect === undefined ? {} : { dialect },
  );
};

/**
 * The rows of one table that are one user's, or are in one partition or one within it, read from
 * the app's own table.
 */
export function readStanding(
  driver: SqlDriver,
  entry: SchemaEntry,
  about: { readonly user: string } | { readonly partition: PartitionKey },
): Promise<Result<readonly StandingRow[], StoreFailure>> {
  return attempt("the rows of an export could not be read", async () => {
    const table: Table = entry.table;
    const postgres = driver.dialect === "postgres";
    const relation = postgres ? pgRelation(table) : quote(table.name);
    const { sql, params } = filter(driver, entry, about);
    const image = driverDialect(driver).capture.image(tableColumns(table), "t");
    const place =
      partitionPlace(table, { dialect: driver.dialect ?? "sqlite" })?.key("t") ?? "NULL";
    const { text, columns } = rowKeySql(table, postgres ? "postgres" : "sqlite");
    const id = text("t");
    const pk = columns.length === 1 ? columns.join("") : `(${columns.join(", ")})`;
    const rows = await driver.all(
      placed(
        driver,
        `SELECT ${id}, ${place}, ${image} FROM ${relation} t WHERE ${pk} IN (SELECT ${columns.join(", ")} FROM ${relation} WHERE ${sql}) ORDER BY ${columns.join(", ")}`,
      ),
      params,
    );
    const places = new Map(rows.map(([key, where]) => [String(key), where]));
    const logged = rows.map(([key = null, , after = null]) => [
      table.name,
      key,
      "insert",
      null,
      after,
    ]);
    const keys = Object.entries(table.columnNames);
    return netOfWrites(new Map([[String(table.name), table]]), logged).flatMap((net) => {
      const change = netChange(net);
      if (change?.kind !== "insert") return [];
      const where = places.get(String(net.key)) ?? null;
      return [
        {
          key: String(net.key),
          partition: where === null ? undefined : String(where),
          row: Object.fromEntries(
            keys.map(([name, column]) => [name, change.row.get(column) ?? null]),
          ),
        },
      ];
    });
  });
}
