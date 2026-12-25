import type {
  Change,
  PartitionKey,
  PeerId,
  RowKey,
  Row,
  RowRecord,
  Stamp,
  State,
  SyncEvent,
  TableName,
  TableState,
} from "@syncmesh/kernel";

import { compareStamp, isCounterRecord, recordRow, withEntry } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";

import type { WriteKeys } from "./state-store.js";
import type { StateLookup } from "./validate.js";

import { column } from "./authority.js";
import { WrongPartition } from "./errors.js";
import { type RowKeys, readKeys } from "./withheld.js";

/** Where the key holder put some rows: said in the partition they left, and in the one they are in. */
interface Placement {
  readonly to: PartitionKey;
  readonly rows: RowKeys;
}

const readPlacement = (row: Row | undefined): Placement | undefined => {
  const to = row?.get(column("to"));
  // SAFETY: a reserved row's cell, whose kind the schema check proved when it was written
  const rows = readKeys(row?.get(column("rows")) as never);
  // SAFETY: the key holder wrote the partition's own key
  return to === undefined || to === null ? undefined : { to: String(to) as PartitionKey, rows };
};

/** The rows one of the key holder's placements names, read from its row. */
export const readPlacedRows = (row: Row): RowKeys => readPlacement(row)?.rows ?? new Map();

const placement = (change: Change): Placement | undefined =>
  change.table === RESERVED.placed && change.kind === "insert"
    ? readPlacement(change.row)
    : undefined;

/** The rows a change says are somewhere else from now on; none for any other change. */
export const placedBy = (change: Change): RowKeys => placement(change)?.rows ?? new Map();

/** Whether a write is the key holder's own move of this row: it leaves one partition, or arrives in another. */
const movesRow = (
  { changes }: Pick<SyncEvent, "changes">,
  { table, key }: Pick<Change, "table" | "key">,
): boolean => changes.some((change) => placedBy(change).get(table)?.has(key) === true);

type Index = ReadonlyMap<TableName, ReadonlyMap<RowKey, PartitionKey>>;

/** By the table's own identity, which stays until another move is folded. */
const indexed = new WeakMap<TableState, Index>();

/** Where each moved row is, by the latest word on it: rows that went and came back are where they are. */
const index = (records: TableState): Index => {
  const held = indexed.get(records);
  if (held !== undefined) return held;
  const latest = new Map<TableName, Map<RowKey, readonly [Stamp, PartitionKey]>>();
  for (const record of records.values()) {
    const placed = readPlacement(recordRow(record));
    const at = record.writeStamp;
    if (placed === undefined || at === undefined) continue;
    for (const [table, keys] of placed.rows) {
      const rows = latest.get(table) ?? new Map<RowKey, readonly [Stamp, PartitionKey]>();
      latest.set(table, rows);
      for (const key of keys) {
        const before = rows.get(key);
        if (before === undefined || compareStamp(at, before[0]) > 0) rows.set(key, [at, placed.to]);
      }
    }
  }
  const built = new Map(
    [...latest].map(([table, rows]) => [
      table,
      new Map([...rows].map(([key, [, to]]) => [key, to] as const)),
    ]),
  );
  indexed.set(records, built);
  return built;
};

/**
 * `state` with every moved row in the partition the key holder's latest word puts it in, whatever
 * order the writes arrived in: a row keeps the partition of the first write that reached it, and
 * a move is the one thing that says otherwise.
 *
 * @param touched The rows that changed, where they are known; every moved row is looked at else.
 */
export function placeMoved(state: State, touched?: WriteKeys): State {
  const records = state.get(RESERVED.placed);
  if (records === undefined || records.size === 0) return state;
  const all = touched === undefined || touched.has(RESERVED.placed);
  let next = state;
  for (const [table, rows] of index(records)) {
    const held = state.get(table);
    if (held === undefined) continue;
    let moved = held;
    const keys = all ? rows.keys() : (touched.get(table) ?? []);
    for (const key of keys) {
      const to = rows.get(key);
      const record: RowRecord | undefined = to === undefined ? undefined : held.get(key);
      if (to === undefined || record === undefined || record.partition === to) continue;
      moved = withEntry(moved, key, { ...record, partition: to });
    }
    if (moved !== held) next = withEntry(next, table, moved);
  }
  return next;
}

/** Why a change may not touch a row from the partition it was written in; nothing where it may. */
export function checkPlace(
  change: Change,
  event: Pick<SyncEvent, "changes" | "partition" | "peerId">,
  authority: PeerId | undefined,
  before: Pick<StateLookup, "partition">,
): WrongPartition | undefined {
  const held = before.partition(change.table, change.key);
  if (held === undefined || held === event.partition) return undefined;
  // the key holder's own move of the row says where it is from now on
  if (event.peerId === authority && movesRow(event, change)) return undefined;
  return new WrongPartition({
    table: String(change.table),
    expected: held,
    message: `the row belongs to ${held}`,
  });
}

/**
 * A row as the key holder's move writes it, as its columns are checked: a counter arrives with
 * every increment it holds, so that a device which held the row counts none twice, and no other
 * write may say one so.
 */
export function withoutCounts(change: Change, event: Pick<SyncEvent, "changes">): Change {
  if (change.kind !== "insert" || !movesRow(event, change)) return change;
  const row = new Map(
    [...change.row].map(([name, value]) => [name, isCounterRecord(value) ? { "+": 0 } : value]),
  );
  return { ...change, row };
}
