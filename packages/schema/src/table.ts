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
  readonly partitionColumn?: PartitionColumn | PartitionThrough | false;
  /**
   * The columns of a key of several, in the key's own order; absent for a key of one column. The
   * key a row syncs under is then their values joined by `/` ({@link keyPart}), and `primaryKey`
   * names the first of them that syncs.
   */
  readonly keyColumns?: readonly KeyColumn[];
}

/** One column of a key of several. */
export interface KeyColumn {
  /** Its name in the database. */
  readonly name: string;
  /** The schema's column; for one that holds a partition's id, which the schema leaves out, the kind of that partition instead. */
  readonly holds: { readonly column: string } | { readonly partition: string };
}

/** A table's partition column: the kind of partition its rows are in, and the SQL name of the column that holds the id. */
export interface PartitionColumn {
  readonly kind: string;
  readonly name: string;
  /** The columns that hold the ids of the partitions around it, outermost first; absent for one within none. */
  readonly outer?: readonly { readonly kind: string; readonly name: string }[];
}

/** A table whose rows are in the partition the rows they point at are in, and which names none itself. */
export interface PartitionThrough {
  readonly kind: string;
  /** The table whose rows are pointed at, which says its own partition. */
  readonly through: Table;
  /** The column of this table that holds the other row's key. */
  readonly column: ColumnName;
  /** That column's name in the database. */
  readonly name: string;
}

/** Where a table's rows are stored, beside what its columns are: the two facts of {@link Table} only storage reads. */
export type TableStorage = Pick<Table, "databaseNames" | "partitionColumn" | "keyColumns">;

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

export function table<const C extends Columns>(
  name: string,
  columns: C,
  keyColumns?: readonly KeyColumn[],
): Table<C, PrimaryKey<C>> {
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
  if (primaryKeys.length === 0 && keyColumns !== undefined)
    panic(`${name}: its key names nothing but the partition a row is in`);
  if (primaryKeys.length !== 1 && keyColumns === undefined)
    panic(`${name}: expected exactly one primaryKey column, found ${primaryKeys.length}`);
  for (const [key, c] of Object.entries(columns)) {
    checkMerge(`${name}.${key}`, c.def);
    checkRetired(name, key, c.def);
  }
  // SAFETY: the key found above, or the first column of one of several; each is a key of C
  const primaryKey = primaryKeys[0] as PrimaryKey<C>;
  for (const each of primaryKeys) checkPrimaryKey(name, each, columns[each]?.def);
  // SAFETY: columnNames was built from Object.keys(columns), so its keys are exactly keyof C
  const names = columnNames as Table<C>["columnNames"];
  return {
    name: tableName,
    columns,
    primaryKey,
    columnNames: names,
    ...(keyColumns !== undefined && { keyColumns }),
  };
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

/** One part of a key of several columns, written so that no value in it can end it early. */
export const keyPart = (text: string): string => text.replaceAll("%", "%25").replaceAll("/", "%2F");

/** The parts of a key of several columns, as {@link keyPart} wrote them. */
export const keyParts = (key: string): readonly string[] =>
  key.split("/").map((part) => part.replaceAll("%2F", "/").replaceAll("%25", "%"));

/**
 * The row key an insert writes under: the primary-key cell's text, or each one's of a key of
 * several, joined. A column of it that holds a partition's id is read from `_partition`, which
 * is what says where a row is beside its cells. `checkValue` proves the cell
 * matches its keyable kind, so json, bytes, null and absence are all errors here, never keys.
 */
export function rowKeyText(t: Table, row: WireRow): Result<string, RowError> {
  if (t.keyColumns === undefined) return cellKeyText(t, t.primaryKey, row);
  return Result.all(
    t.keyColumns.map(({ holds, name }) =>
      "column" in holds
        ? cellKeyText(t, holds.column, row)
        : partitionKeyText(t, holds.partition, name, row),
    ),
  ).map((parts) => parts.map(keyPart).join("/"));
}

/** The id of a row's own partition, as a key that holds it says it. */
function partitionKeyText(
  t: Table,
  kind: string,
  name: string,
  row: WireRow,
): Result<string, RowError> {
  const said = scalarText(row["_partition"]);
  const own = t.partitionColumn || undefined;
  const at =
    own === undefined || "through" in own
      ? -1
      : [...(own.outer ?? []), own].findIndex((each) => each.kind === kind);
  const ids = said?.slice(said.indexOf(":") + 1).split("/");
  const id = ids?.length === 1 ? ids[0] : ids?.[at];
  return id === undefined || at === -1
    ? Result.err(
        new ColumnCheckFailed({
          column: name,
          cause: new KindMismatch({ expected: "text", message: "the row names no partition" }),
          message: `${name}: part of the key, and the row does not say which partition it is in`,
        }),
      )
    : Result.ok(id);
}

/** One key cell's text, checked against its column. */
function cellKeyText(t: Table, key: string, row: WireRow): Result<string, RowError> {
  const column = t.columns[key];
  if (column === undefined) {
    return Result.err(
      new UnknownColumn({
        column: key,
        message: `${String(t.name)} was not built by table()`,
      }),
    );
  }
  const value = row[key];
  return checkValue(column, value)
    .mapError(
      (cause) =>
        new ColumnCheckFailed({
          column: key,
          cause,
          message: `${key}: ${cause.message}`,
        }),
    )
    .andThen(() => {
      const text = scalarText(value);
      return text === undefined
        ? Result.err(
            new ColumnCheckFailed({
              column: key,
              cause: new KindMismatch({ expected: column.def.kind, message: "not a scalar key" }),
              message: `${key}: a key must be scalar`,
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
