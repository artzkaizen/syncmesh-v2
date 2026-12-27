import type { Row, RowKey, TableName } from "./change.js";
import type { PartitionKey } from "./partition.js";

import { isVisible, type RowRecord } from "./record.js";

export type TableState = ReadonlyMap<RowKey, RowRecord>;

export type State = ReadonlyMap<TableName, TableState>;

/** One entry of a {@link State}, addressed — what a snapshot ships and a repair carries. */
export interface KeyedRecord {
  readonly table: TableName;
  readonly key: RowKey;
  readonly record: RowRecord;
}

export const emptyState = (): State => new Map();

/** Every record of the state, addressed: tombstones and rows not yet written included. */
export function* keyedRecords(state: State): Generator<KeyedRecord> {
  for (const [table, records] of state)
    for (const [key, record] of records) yield { table, key, record };
}

export function getRecord(state: State, table: TableName, key: RowKey): RowRecord | undefined {
  return state.get(table)?.get(key);
}

/** The row's current values, or `undefined` when it is absent or deleted. */
export function readRow(state: State, table: TableName, key: RowKey): Row | undefined {
  const record = getRecord(state, table, key);
  if (record === undefined || !isVisible(record)) return undefined;
  return recordRow(record);
}

/** Every visible row of the table. */
export function readRows(state: State, table: TableName): ReadonlyMap<RowKey, Row> {
  const rows = new Map<RowKey, Row>();
  for (const [key, record] of state.get(table) ?? [])
    if (isVisible(record)) rows.set(key, recordRow(record));
  return rows;
}

/** Every visible row of the table that belongs to `partition`. */
export function readRowsIn(
  state: State,
  table: TableName,
  partition: PartitionKey,
): ReadonlyMap<RowKey, Row> {
  const rows = new Map<RowKey, Row>();
  for (const [key, record] of state.get(table) ?? []) {
    if (record.partition === partition && isVisible(record)) rows.set(key, recordRow(record));
  }
  return rows;
}

/** A record's cells as the row they are, whether or not it is visible. */
export const recordRow = (record: RowRecord): Row =>
  new Map([...record.cells].map(([column, cell]) => [column, cell.value]));
