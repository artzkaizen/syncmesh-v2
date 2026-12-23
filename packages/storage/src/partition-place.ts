import type { PartitionKey } from "@syncmesh/kernel";
import type { PartitionColumn, PartitionThrough, Table } from "@syncmesh/schema";

import { partitionId, partitionIds, partitionKind } from "@syncmesh/kernel";
import { PARTITION_COLUMN } from "@syncmesh/schema";

import type { SqlDialect } from "./driver.js";
import type { TableColumns } from "./identifiers.js";

import { columnSql, pgRelation, quote, sqlIdentifier, tableColumns } from "./identifiers.js";

/** Where a table keeps each row's partition, and in what form. */
export interface PartitionPlace {
  /**
   * The columns, quoted: one, or for a partition within others one for each, outermost first.
   * None for a table whose rows are placed by another's.
   */
  readonly columns: readonly string[];
  /**
   * What each column holds for a row of `partition`: the ids in the app's own columns, the whole
   * key in the hidden one, and nothing for a partition of another kind.
   */
  readonly held: (partition: PartitionKey | undefined) => readonly (string | null)[];
  /** The row's whole partition key as SQL, read from `alias` (`NEW`, `OLD`) or from the table itself. */
  readonly key: (alias?: string) => string;
  /** The kind of partition the app's own column holds ids of; absent for the hidden column, which holds any key. */
  readonly kind?: string;
}

/** A table as SQL names it. */
export const relationSql = (
  table: Pick<Table, "name" | "relation">,
  dialect: SqlDialect,
): string => (dialect === "postgres" ? pgRelation(table) : quote(table.name));

/**
 * The ids that say where a row is, as one SQL text in the form a partition's key has: read from
 * its own columns, or from the row it points at.
 *
 * @param alias What the row is called where this is read; its table's own name when absent.
 */
export const placedId = (
  own: PartitionColumn | PartitionThrough,
  dialect: SqlDialect,
  alias?: string,
): string => {
  const from = alias === undefined ? "" : `${alias}.`;
  if ("through" in own) {
    const { through, name } = own;
    const inner = through.partitionColumn;
    // the schema lets a table be placed only by one that says its own place
    if (inner === undefined || inner === false) return "NULL";
    // no table of the app's is called so, and one placed by one placed by another has two of them
    const at = sqlIdentifier(`${(alias ?? "").replaceAll('"', "")}_placing`);
    const pk = through.columnNames[through.primaryKey];
    const key = pk === undefined ? '"id"' : columnSql(through, pk);
    return `(SELECT ${placedId(inner, dialect, at)} FROM ${relationSql(through, dialect)} ${at} WHERE ${at}.${key} = ${from}${sqlIdentifier(name)})`;
  }
  // `||` answers NULL where any id is missing: a row half placed is placed nowhere
  return [...(own.outer ?? []), own]
    .map(({ name }) => `${from}${sqlIdentifier(name)}`)
    .join(` || '/' || `);
};

/** How {@link partitionPlace} reads. */
export interface PlaceReading {
  readonly dialect: SqlDialect;
  /** The hidden column's name for a table that declares none of its own; `false` for a store that keeps none. */
  readonly hidden?: string | false | undefined;
}

/**
 * How a table keeps its rows' partition: the app's own columns holding the ids, a column that
 * points at the row that holds them, or the hidden column holding the whole key. `undefined` for a
 * table with none of these.
 */
export function partitionPlace(
  table: Pick<Table, "name" | "relation" | "partitionColumn">,
  { dialect, hidden = PARTITION_COLUMN }: PlaceReading,
): PartitionPlace | undefined {
  const own = table.partitionColumn;
  if (own === false) return undefined;
  if (own === undefined) {
    if (hidden === false) return undefined;
    const column = sqlIdentifier(hidden);
    return {
      columns: [column],
      held: (partition) => [partition ?? null],
      key: (alias) => (alias === undefined ? column : `${alias}.${column}`),
    };
  }
  const { kind } = own;
  const through = "through" in own;
  const columns = through ? [] : [...(own.outer ?? []), own].map(({ name }) => sqlIdentifier(name));
  return {
    columns,
    kind,
    held: (partition) => {
      if (partition === undefined || partitionKind(partition) !== kind)
        return columns.map(() => null);
      // an id may hold a slash where its kind is within none and holds none
      if (columns.length === 1) return [partitionId(partition)];
      return through ? [] : partitionIds(partition);
    },
    // a kind follows the table grammar, so it is its own literal. A row that points at another is
    // named by its table where nobody named it: the other may have a column called the same
    key: (alias) =>
      `('${kind}:' || ${placedId(own, dialect, alias ?? (through ? relationSql(table, dialect) : undefined))})`,
  };
}

/** The key under which a logged row image carries the id of the partition its own columns put it in; no column can be named so. */
export const PLACED = "_partition";

/**
 * A captured row's logged image. For a table whose own columns say its partition the image
 * carries that id too, under {@link PLACED}, so a write that sets the column is seen even when it
 * changes nothing else. Any other table's image is its columns alone.
 */
export const placedImage = (
  image: (columns: TableColumns, alias: string, also?: readonly string[]) => string,
  table: Table,
  alias: string,
  dialect: SqlDialect,
): string => {
  const columns = tableColumns(table);
  const own = table.partitionColumn;
  if (own === undefined || own === false) return image(columns, alias);
  return image(columns, alias, [`'${PLACED}', ${placedId(own, dialect, alias)}`]);
};
