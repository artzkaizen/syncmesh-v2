import type { ColumnName, PartitionKey, TableName } from "@syncmesh/kernel";

import { partitionId, partitionKind } from "@syncmesh/kernel";
import { PARTITION_COLUMN, postgresSource, type Table } from "@syncmesh/schema";

/*
 * Every identifier below reaches the SQL as a parsed brand — TableName / ColumnName, grammar
 * `^[a-z][a-zA-Z0-9_]{0,63}$`, refused by the schema before a table exists — never as a raw
 * string, and no row or caller value is ever interpolated: DDL cannot take bind parameters, so
 * validated, quoted identifiers are the whole defence, the same one `sql.identifier` gives.
 */
export const quote = (name: TableName | ColumnName) => `"${String(name).replaceAll('"', '""')}"`;
export const literal = (name: TableName) => `'${String(name).replaceAll("'", "''")}'`;

/** Any name as a quoted identifier: a column's database name is the app's, so it is quoted and never trusted. */
export const sqlIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The name the database gives a column: the one its Drizzle table declares, or the column's own. */
export const storedName = (
  table: Pick<Table, "databaseNames">,
  name: ColumnName | string,
): string => table.databaseNames?.[name] ?? name;

/** A column as SQL writes it: its {@link storedName}, quoted. */
export const columnSql = (table: Pick<Table, "databaseNames">, name: ColumnName) =>
  sqlIdentifier(storedName(table, name));

/**
 * The table's columns as `[key, brand, column, sql]`, `sql` being the column as SQL writes it; a
 * key `table()` did not validate has no brand and is skipped.
 */
export const tableColumns = (table: Table) =>
  Object.entries(table.columns).flatMap(([key, column]) => {
    const name = table.columnNames[key];
    return name === undefined ? [] : [[key, name, column, columnSql(table, name)] as const];
  });

/** Where a table keeps each row's partition, and in what form. */
export interface PartitionPlace {
  /** The column, quoted. */
  readonly column: string;
  /** What the column holds for a row of `partition`: its id in the app's own column, the whole key in the hidden one. */
  readonly held: (partition: PartitionKey | undefined) => string | null;
  /** The row's whole partition key as SQL, read from `alias` (`NEW`, `OLD`) or from the table itself. */
  readonly key: (alias?: string) => string;
  /** The kind of partition the app's own column holds ids of; absent for the hidden column, which holds any key. */
  readonly kind?: string;
}

/**
 * How a table keeps its rows' partition: the app's own column holding the id, or the hidden
 * column holding the whole key. `undefined` for a table with neither.
 *
 * @param hidden the hidden column's name for a table that declares none of its own; `false` for a store that keeps none
 */
export function partitionPlace(
  table: Pick<Table, "partitionColumn">,
  hidden: string | false = PARTITION_COLUMN,
): PartitionPlace | undefined {
  const own = table.partitionColumn;
  if (own === false) return undefined;
  if (own === undefined) {
    if (hidden === false) return undefined;
    const column = sqlIdentifier(hidden);
    return {
      column,
      held: (partition) => partition ?? null,
      key: (alias) => (alias === undefined ? column : `${alias}.${column}`),
    };
  }
  const column = sqlIdentifier(own.name);
  return {
    column,
    kind: own.kind,
    held: (partition) =>
      partition !== undefined && partitionKind(partition) === own.kind
        ? partitionId(partition)
        : null,
    // a kind follows the table grammar, so it is its own literal; `||` answers NULL for a NULL id
    key: (alias) => `('${own.kind}:' || ${alias === undefined ? column : `${alias}.${column}`})`,
  };
}

/** What `tableColumns` returns, or any filter of it. */
export type TableColumns = ReturnType<typeof tableColumns>;

/**
 * The columns whose values the fold carries: every column but a document's and those derived from
 * one. A document column's cell holds its lineage (RFC-0023 §6.1), not the bytes the app reads,
 * and a derived column is computed by each replica (§16.4), so the projection never writes either
 * and capture never logs a change to them — the materialiser owns those columns.
 */
export const valueColumns = (table: Table) =>
  tableColumns(table).filter(
    ([, , column]) => column.def.doc === undefined && column.def.derived === undefined,
  );

/** The columns a row write may never set: documents and the columns derived from them. */
export const guardedColumns = (table: Table) =>
  tableColumns(table).filter(
    ([, , column]) => column.def.doc !== undefined || column.def.derived !== undefined,
  );

/** Quote schema and table independently. Never split a legacy replication ID on underscores. */
export function pgRelation(table: Pick<Table, "name" | "relation">) {
  if (!table.relation) return quote(table.name);
  const { schema, name } = postgresSource(table);
  return [schema, name].map((part) => '"' + part.replaceAll('"', '""') + '"').join(".");
}

/** Schemas must exist before table creation, including on an empty replica. */
export function applicationSchemas(tables: readonly Table[]) {
  const names = new Set(
    tables.flatMap((table) => (table.relation ? [postgresSource(table).schema] : [])),
  );
  return [...names].map(
    (name) => 'CREATE SCHEMA IF NOT EXISTS "' + String(name).replaceAll('"', '""') + '"',
  );
}

/** The key under which a logged row image carries the id in the app's own partition column; no column can be named so. */
export const PLACED = "_partition";

/**
 * A captured row's logged image. For a table that keeps its partition's id in a column of its
 * own the image carries that id too, under {@link PLACED}, so a write that sets the column is
 * seen even when it changes nothing else. Any other table's image is its columns alone.
 */
export const placedImage = (
  image: (columns: TableColumns, alias: string, also?: readonly string[]) => string,
  table: Table,
  alias: string,
): string => {
  const columns = tableColumns(table);
  const own = table.partitionColumn;
  if (own === undefined || own === false) return image(columns, alias);
  return image(columns, alias, [`'${PLACED}', ${alias}.${sqlIdentifier(own.name)}`]);
};
