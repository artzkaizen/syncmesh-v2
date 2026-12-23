import type { CellValue, ColumnName, TableName } from "@syncmesh/kernel";

import { Result, TaggedError, panic } from "@syncmesh/result";

import type { AnyColumn, ColumnDef, Value } from "./column.js";

import { KindMismatch, checkValue, scalarText, type ColumnError } from "./check.js";
import { checkMerge } from "./column.js";
import { parseColumnName, parseTableName } from "./names.js";

export type Columns = Readonly<Record<string, AnyColumn>>;

export interface Table<
  C extends Columns = Columns,
  PK extends keyof C & string = keyof C & string,
> {
  /** Qualified PostgreSQL relation. Absent for a legacy flat or public table. */
  readonly relation?: string;
  readonly name: TableName;
  readonly columns: C;
  readonly primaryKey: PK;
  /** `ColumnName` for every key of `columns`, validated once at definition time. */
  readonly columnNames: Readonly<Record<keyof C & string, ColumnName>>;
  /**
   * The SQL name of each column whose name in the database is not its key, as the Drizzle table
   * declares it (`authorId: text("author_id")`). Absent when every column is stored under its key.
   */
  readonly databaseNames?: Readonly<Record<string, string>>;
  /**
   * The app's own column that holds the id of the partition a row is in, or `false` for a table
   * with no such column, whose partition has one instance (`everyone`, `deviceOnly`). Absent, the
   * table keeps the whole partition key in a hidden `_partition` column.
   */
  readonly partitionColumn?: PartitionColumn | false;
}

/** A table's partition column: the kind of partition its rows are in, and the SQL name of the column that holds the id. */
export interface PartitionColumn {
  readonly kind: string;
  readonly name: string;
  /** The columns that hold the ids of the partitions around it, outermost first; absent for one within none. */
  readonly outer?: readonly { readonly kind: string; readonly name: string }[];
}

/** Where a table's rows are stored, beside what its columns are: the two facts of {@link Table} only storage reads. */
export type TableStorage = Pick<Table, "databaseNames" | "partitionColumn">;

type IsPrimaryKey<Col> = Col extends { readonly __primaryKey?: infer P }
  ? unknown extends P
    ? boolean
    : P
  : never;
/** Omittable on an insert: a nullable column reads as `null` when it was never written. */
type IsOptionalOnInsert<Col> = Col extends { readonly __nullable?: infer N }
  ? N extends true
    ? true
    : false
  : never;

export type PrimaryKey<C extends Columns> = {
  [K in keyof C & string]: IsPrimaryKey<C[K]> extends false ? never : K;
}[keyof C & string];

/** A full row as the app sees it. */
export type Row<T extends Table> = {
  readonly [K in keyof T["columns"] & string]: Value<T["columns"][K]>;
};

/** What `insert` requires: a nullable column may be omitted and reads as `null`, a lattice column as empty. */
export type InsertRow<T extends Table> = {
  readonly [
    K in keyof T["columns"] & string as IsOptionalOnInsert<T["columns"][K]> extends true ? never : K
  ]: Value<T["columns"][K]>;
} & {
  readonly [
    K in keyof T["columns"] & string as IsOptionalOnInsert<T["columns"][K]> extends true ? K : never
  ]?: Value<T["columns"][K]>;
};

/** Zero or two primary keys, a reserved name, or an invalid identifier — thrown at module load. */
export class InvalidTableDefinition extends Error {
  override readonly name = "InvalidTableDefinition";
}

/** The row key comes from this column: it must be keyable, present on every insert, and unique per row. */
function checkPrimaryKey(table: string, key: string, def: ColumnDef | undefined): void {
  if (def?.kind !== "text" && def?.kind !== "uuid" && def?.kind !== "integer") {
    panic(`${table}.${key}: a primary key must be text, uuid or integer, not ${String(def?.kind)}`);
  }
  if (def.nullable) panic(`${table}.${key}: a primary key cannot be nullable`);
}

/**
 * A retired column is one this build stops writing (D31), so its inserts omit it — and an older
 * build that still declares it NOT NULL refuses every one of them. Only a nullable column can
 * retire; a key never can.
 */
function checkRetired(table: string, key: string, def: ColumnDef): void {
  if (def.retired !== true) return;
  if (def.primaryKey) panic(`${table}.${key}: a primary key cannot be retired`);
  if (!def.nullable)
    panic(
      `${table}.${key}: a retired column must be nullable; an older build refuses an insert that omits a NOT NULL column`,
    );
}

export function table<const C extends Columns>(name: string, columns: C): Table<C, PrimaryKey<C>> {
  const parsedName = parseTableName(name);
  if (parsedName.isErr()) panic(`${name}: ${parsedName.error.message}`);
  const tableName = parsedName.value;
  const columnNames: Record<string, ColumnName> = {};
  for (const key of Object.keys(columns)) {
    const parsedColumn = parseColumnName(key);
    if (parsedColumn.isErr()) panic(`${name}.${key}: ${parsedColumn.error.message}`);
    columnNames[key] = parsedColumn.value;
  }
  const primaryKeys = Object.entries(columns)
    .filter(([, c]) => c.def.primaryKey)
    .map(([k]) => k);
  if (primaryKeys.length !== 1)
    panic(`${name}: expected exactly one primaryKey column, found ${primaryKeys.length}`);
  for (const [key, c] of Object.entries(columns)) {
    checkMerge(`${name}.${key}`, c.def);
    checkRetired(name, key, c.def);
  }
  // SAFETY: exactly one primary key was found above and it is a key of C
  const primaryKey = primaryKeys[0] as PrimaryKey<C>;
  checkPrimaryKey(name, String(primaryKey), columns[primaryKey]?.def);
  // SAFETY: columnNames was built from Object.keys(columns), so its keys are exactly keyof C
  const names = columnNames as Table<C>["columnNames"];
  return { name: tableName, columns, primaryKey, columnNames: names };
}

export class UnknownColumn extends TaggedError("UnknownColumn")<{
  column: string;
  message: string;
}> {}

export class ColumnCheckFailed extends TaggedError("ColumnCheckFailed")<{
  column: string;
  cause: ColumnError;
  message: string;
}> {}

export type RowError = UnknownColumn | ColumnCheckFailed;

export type WireRow = Readonly<Record<string, CellValue | undefined>>;

/**
 * The row key an insert writes under: the primary-key cell's text. `checkValue` proves the cell
 * matches its keyable kind, so json, bytes, null and absence are all errors here, never keys.
 */
export function rowKeyText(t: Table, row: WireRow): Result<string, RowError> {
  const column = t.columns[t.primaryKey];
  if (column === undefined) {
    return Result.err(
      new UnknownColumn({
        column: t.primaryKey,
        message: `${String(t.name)} was not built by table()`,
      }),
    );
  }
  const value = row[t.primaryKey];
  return checkValue(column, value)
    .mapError(
      (cause) =>
        new ColumnCheckFailed({
          column: t.primaryKey,
          cause,
          message: `${t.primaryKey}: ${cause.message}`,
        }),
    )
    .andThen(() => {
      const text = scalarText(value);
      return text === undefined
        ? Result.err(
            new ColumnCheckFailed({
              column: t.primaryKey,
              cause: new KindMismatch({ expected: column.def.kind, message: "not a scalar key" }),
              message: `${t.primaryKey}: a key must be scalar`,
            }),
          )
        : Result.ok(text);
    });
}

/**
 * Validates wire-form values against the table. `insert` checks every column (an omitted
 * nullable or lattice column is fine); `update` checks only the columns present.
 */
export function checkRow(
  t: Table,
  row: WireRow,
  mode: "insert" | "update",
): Result<void, RowError> {
  for (const key of Object.keys(row)) {
    if (!Object.hasOwn(t.columns, key))
      return Result.err(
        new UnknownColumn({ column: key, message: `${String(t.name)} has no column ${key}` }),
      );
  }
  const keys = mode === "insert" ? Object.keys(t.columns) : Object.keys(row);
  for (const key of keys) {
    const column = t.columns[key];
    if (column === undefined) continue;
    const value = row[key];
    // omitted on an insert: a nullable column means `null`, a lattice column means its empty state,
    // and an absent lattice cell reads as that empty state on every peer alike. A derived column is
    // never written at all: each replica computes it from the document (RFC-0023 §4.1)
    if (
      mode === "insert" &&
      value === undefined &&
      (column.def.nullable || column.def.derived !== undefined)
    )
      continue;
    const r = checkValue(column, value);
    if (r.isErr())
      return Result.err(
        new ColumnCheckFailed({
          column: key,
          cause: r.error,
          message: `${key}: ${r.error.message}`,
        }),
      );
  }
  return Result.ok(undefined);
}
