import type { PartitionKey } from "@syncmesh/kernel";
import type { Table } from "@syncmesh/schema";

import { parsePartitionKey } from "@syncmesh/kernel";

import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { partitionPlace, relationSql } from "./partition-place.js";
import { rowKeySql } from "./row-key.js";

/** How many keys one statement asks about. */
const MOST = 500;

/** Which partition each of some rows is in, read from the app's own table; a row that is not there is absent. */
export async function readPlaces(
  driver: SqlDriver,
  table: Table,
  keys: readonly string[],
): Promise<ReadonlyMap<string, PartitionKey>> {
  const { name: dialect, placeholder } = driverDialect(driver);
  const place = partitionPlace(table, { dialect })?.key("t");
  const found = new Map<string, PartitionKey>();
  if (place === undefined) return found;
  const key = rowKeySql(table, dialect).text("t");
  for (let at = 0; at < keys.length; at += MOST) {
    const some = keys.slice(at, at + MOST);
    const marks = some.map((_, i) => placeholder(i + 1)).join(", ");
    const rows = await driver.all(
      `SELECT ${key}, ${place} FROM ${relationSql(table, dialect)} t WHERE ${key} IN (${marks})`,
      some,
    );
    for (const [id, held] of rows)
      if (held !== null && held !== undefined)
        parsePartitionKey(String(held)).map((partition) => found.set(String(id), partition));
  }
  return found;
}
