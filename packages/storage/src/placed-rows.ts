import type { Change, PartitionKey } from "@syncmesh/kernel";
import type { Table } from "@syncmesh/schema";

import { WrongPartition } from "@syncmesh/engine";
import { partitionId, partitionKind } from "@syncmesh/kernel";
import { PARTITION_COLUMN } from "@syncmesh/schema";

import type { Net } from "./capture.js";
import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { pgRelation, quote } from "./identifiers.js";
import { PLACED, partitionPlace } from "./partition-place.js";
import { rowKeySql } from "./row-key.js";

/** Where a write's rows are placed: the partition it is about, and the hidden column's name. */
export interface PlaceOptions {
  readonly partition?: PartitionKey;
  /** The hidden column the whole key is stamped into. Default `_partition`. */
  readonly partitionColumn?: string;
}

/** Whether a row's logged images show its partition column set to another id, or cleared. */
function isMoved({ table, before, after, inserted }: Net, partition: PartitionKey | undefined) {
  if (after === undefined) return false;
  const [was, is] = [before?.[PLACED] ?? null, after[PLACED] ?? null];
  // a row the write made, for the first time or again, may leave the id out
  if (before !== undefined && !inserted) return is !== was;
  const own = table.partitionColumn || undefined;
  const held =
    partition === undefined || partitionKind(partition) !== own?.kind
      ? null
      : partitionId(partition);
  return is !== null && held !== null && is !== held;
}

/**
 * The refusal for the first row a write set to another partition's id, read from what capture
 * logged of each row before and after. An insert may leave the column out or name the write's
 * own partition; an update leaves it as it was. The app never sets the column and cannot move a
 * row with it, and a write that touches nothing else is still seen here.
 */
export function misplaced(
  nets: readonly Net[],
  partition: PartitionKey | undefined,
): WrongPartition | undefined {
  const moved = nets.find((net) => {
    const own = net.table.partitionColumn;
    return own !== undefined && own !== false && isMoved(net, partition);
  });
  if (moved === undefined) return undefined;
  const name = String(moved.table.name);
  return new WrongPartition({
    table: name,
    expected: String(partition ?? moved.before?.[PLACED] ?? ""),
    message: `${name}: the column that holds the id of the partition a row is in is filled by syncmesh; a write neither sets it to another partition's id nor clears it`,
  });
}

/** What a write did, as capture read it: the changes its event carries, and each row's net effect. */
export interface Written {
  readonly changes: readonly Change[];
  readonly nets: readonly Net[];
}

/** Stamps the whole partition key onto each row the write inserted into a table that keeps the hidden column. */
async function stampHidden(
  driver: SqlDriver,
  tables: ReadonlyMap<string, Table>,
  changes: readonly Change[],
  { partition, partitionColumn }: PlaceOptions,
) {
  if (partition === undefined) return;
  const { capture } = driverDialect(driver);
  const hidden = partitionColumn ?? PARTITION_COLUMN;
  for (const change of changes) {
    const table = tables.get(String(change.table));
    const pk = table?.columnNames[table.primaryKey];
    if (change.kind !== "insert" || table === undefined || pk === undefined) continue;
    if (table.partitionColumn !== undefined) continue;
    await driver.run(capture.stampPartition(table, pk, hidden), [partition, String(change.key)]);
  }
}

/** Fills the partition's id into each row the write made in a table that keeps it in a column of its own. */
async function fillOwn(driver: SqlDriver, nets: readonly Net[], partition: PartitionKey) {
  const dialect = driverDialect(driver);
  for (const { table, key, after, inserted } of nets) {
    const place =
      table.partitionColumn === undefined
        ? undefined
        : partitionPlace(table, { dialect: dialect.name });
    // a write about another kind of partition is the validator's to refuse
    const held = place?.held(partition) ?? [];
    if (!inserted || after === undefined) continue;
    if (place === undefined || held.length === 0 || held.includes(null)) continue;
    const relation = dialect.name === "postgres" ? pgRelation(table) : quote(table.name);
    await driver.run(
      `UPDATE ${relation} SET ${place.columns.map((column, at) => `${column} = ${dialect.placeholder(at + 1)}`).join(", ")} WHERE ${rowKeySql(table, dialect.name).is(dialect.placeholder(held.length + 1))} AND (${place.columns.map((column) => `${column} IS NULL`).join(" OR ")})`,
      [...held, String(key)],
    );
  }
}

/**
 * Places a write's rows in its partition, guard in its fold state so none of it is captured: a
 * table that keeps the hidden column has the whole key stamped onto each row the write inserted,
 * and a table that keeps the partition's id in a column of its own has the id filled in where
 * the write made a row and left it out.
 */
export async function placeRows(
  driver: SqlDriver,
  tables: ReadonlyMap<string, Table>,
  { changes, nets }: Written,
  options: PlaceOptions,
): Promise<void> {
  await stampHidden(driver, tables, changes, options);
  if (options.partition !== undefined) await fillOwn(driver, nets, options.partition);
}
