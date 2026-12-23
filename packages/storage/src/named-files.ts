import type { FileRef, FileRules, SchemaEntry, Table } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";
import { readFileRef } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";

import { columnSql, pgRelation, quote } from "./identifiers.js";
import { partitionPlace } from "./partition-place.js";
import { rowKeySql } from "./row-key.js";
import { turnTakingDriver } from "./sql.js";

/** One file a live row names: which row and column, what the column takes, and the partition it is in. */
export interface NamedFile {
  readonly table: string;
  readonly column: string;
  readonly key: string;
  readonly partition: string | undefined;
  readonly ref: FileRef;
  readonly rules: FileRules;
}

/** One file or rows by key, where not every one is asked about. */
export interface NamedAbout {
  readonly hash?: string;
  readonly keys?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The files one column's rows name: each row's key, its partition, and the cell as the driver has it. */
const columnRows = (
  connection: SqlDriver,
  table: Table,
  column: string,
  hash: string | undefined,
) => {
  const postgres = connection.dialect === "postgres";
  const key = rowKeySql(table, postgres ? "postgres" : "sqlite").text("t");
  const relation = postgres ? pgRelation(table) : quote(table.name);
  const place =
    partitionPlace(table, { dialect: postgres ? "postgres" : "sqlite" })?.key("t") ?? "NULL";
  // SAFETY: a declared file column, by the database name the table itself gave it
  const col = columnSql(table, column as Parameters<typeof columnSql>[1]);
  const asked = postgres
    ? ` AND t.${col} ->> 'hash' = $1`
    : ` AND json_extract(t.${col}, '$.hash') = ?`;
  return turnTakingDriver(connection).all(
    `SELECT ${key}, ${place}, ${postgres ? `t.${col}::text` : `t.${col}`} FROM ${relation} t WHERE t.${col} IS NOT NULL${hash === undefined ? "" : asked}`,
    hash === undefined ? [] : [hash],
  );
};

const parseCell = (text: string): FileRef | undefined =>
  // SAFETY: a JSON column's text: an object, a list or a scalar, read as a file or as none
  Result.try(() => JSON.parse(text) as Parameters<typeof readFileRef>[0])
    .map(readFileRef)
    .unwrapOr(undefined);

/** Every file the live rows name in the columns declared to hold one, read from the app's own tables. */
export async function readNamedFiles(
  driver: SqlDriver,
  entries: readonly SchemaEntry[],
  about: NamedAbout = {},
): Promise<readonly NamedFile[]> {
  const found: NamedFile[] = [];
  const asked = entries.flatMap(({ table, files }) =>
    [...(files ?? [])].map(([column, rules]) => ({ table, column, rules })),
  );
  for (const { table, column, rules } of asked) {
    const name = String(table.name);
    const keys = about.keys?.get(name);
    if (about.keys !== undefined && keys === undefined) continue;
    for (const [key, where, value] of await columnRows(driver, table, column, about.hash)) {
      if (keys?.has(String(key)) === false) continue;
      const ref = parseCell(String(value));
      if (ref === undefined) continue;
      const partition = where === null || where === undefined ? undefined : String(where);
      found.push({ table: name, column, key: String(key), partition, ref, rules });
    }
  }
  return found;
}
