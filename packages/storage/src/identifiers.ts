import type { ColumnName, TableName } from "@syncmesh/kernel";

import { postgresSource, type Table } from "@syncmesh/schema";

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
