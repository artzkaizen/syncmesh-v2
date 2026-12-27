import type { KeyColumn, Table } from "@syncmesh/schema";

import type { SqlDialect } from "./driver.js";

import { columnSql, sqlIdentifier } from "./identifiers.js";

/** How SQL reads and finds a row's key. */
export interface RowKeySql {
  /** The key as the text a row is synced under, read from `alias` (`NEW`, `t`) or from the table itself. */
  readonly text: (alias?: string) => string;
  /** The condition that a row's key is the one bound at `mark`. */
  readonly is: (mark: string) => string;
  /** The columns the key is of, quoted: one, or each of a key of several, in the key's own order. */
  readonly columns: readonly string[];
}

const castText = (column: string, dialect: SqlDialect): string =>
  dialect === "postgres" ? `${column}::text` : `CAST(${column} AS TEXT)`;

/** One part of a key of several columns, written so that no value in it can end it early: `keyPart` in the schema is the same in code. */
const partSql = (column: string, dialect: SqlDialect): string =>
  `replace(replace(${castText(column, dialect)}, '%', '%25'), '/', '%2F')`;

/** A table's key as SQL: its one key column, or for a key of several their values joined by `/`. */
export function rowKeySql(
  table: Pick<Table, "primaryKey" | "columnNames" | "databaseNames" | "keyColumns">,
  dialect: SqlDialect,
): RowKeySql {
  const at = (alias: string | undefined, column: string) =>
    alias === undefined ? column : `${alias}.${column}`;
  const { keyColumns } = table;
  if (keyColumns === undefined) {
    const named = table.columnNames[table.primaryKey];
    // a schema's table always has its key among its columns
    const column = named === undefined ? '"id"' : columnSql(table, named);
    return {
      text: (alias) => castText(at(alias, column), dialect),
      is: (mark) => `${column} = ${mark}`,
      columns: [column],
    };
  }
  const columns = keyColumns.map((each: KeyColumn) => sqlIdentifier(each.name));
  const text = (alias?: string) =>
    columns.map((column) => partSql(at(alias, column), dialect)).join(" || '/' || ");
  return { text, is: (mark) => `(${text()}) = ${mark}`, columns };
}
