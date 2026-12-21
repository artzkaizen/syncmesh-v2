import type {
  Cell,
  CellRule,
  ColumnName,
  MergeSpec,
  RowKey,
  RowRecord,
  Stamp,
  State,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";

import {
  compareStamp,
  counterDelta,
  eventStamp,
  isRowChange,
  mergeRecord,
  readLineageCell,
  recordWithout,
  withoutEntries,
} from "@syncmesh/kernel";
import { blankRulesOut } from "@syncmesh/wire";

import type { StoredEvent } from "./store.js";

import { foldable } from "./columns.js";

/**
 * A write a blank rules out, as its rows are told of it: its stamp, which the blank carries, and
 * the event itself where the log still held it.
 */
export interface RuledOut {
  readonly stamp: Stamp;
  readonly rows: ReadonlyMap<TableName, ReadonlySet<RowKey>>;
  readonly event?: SyncEvent | undefined;
}

/** The rows a blank names, by table. */
export const blankRows = (event: SyncEvent): Map<TableName, Set<RowKey>> => {
  const rows = new Map<TableName, Set<RowKey>>();
  for (const [table, key] of event.blank?.touched ?? [])
    rows.set(table, (rows.get(table) ?? new Set()).add(key));
  return rows;
};

/** The write a blank rules out, with the event it displaced when the log held one. */
export const ruledOut = (blank: SyncEvent, displaced?: SyncEvent): RuledOut => {
  const rows = blankRows(blank);
  for (const change of displaced?.changes ?? [])
    if (foldable(change))
      rows.set(change.table, (rows.get(change.table) ?? new Set()).add(change.key));
  return { stamp: eventStamp(blank), rows, event: displaced };
};

/** Every row a set of ruled-out writes names. */
export const rowsNamed = (gone: readonly RuledOut[]): Map<TableName, Set<RowKey>> => {
  const keys = new Map<TableName, Set<RowKey>>();
  for (const { rows } of gone)
    for (const [table, set] of rows)
      for (const key of set) keys.set(table, (keys.get(table) ?? new Set()).add(key));
  return keys;
};

const same = (a: Stamp | undefined, b: Stamp): boolean =>
  a !== undefined && compareStamp(a, b) === 0;

/** Whether `record` still shows the write stamped `stamp`: a mark, a cell or a genesis of its. */
export const marked = (record: RowRecord | undefined, stamp: Stamp): boolean => {
  if (record === undefined) return false;
  if (same(record.writeStamp, stamp) || same(record.deleteStamp, stamp)) return true;
  for (const cell of record.cells.values()) {
    if (same(cell.stamp, stamp)) return true;
    if (readLineageCell(cell.value).geneses.some((genesis) => same(genesis.stamp, stamp)))
      return true;
  }
  return false;
};

/** One write's increments on one row, by counter column: what its blank takes back out. */
const increments = (event: SyncEvent | undefined, table: TableName, key: RowKey) => {
  const found = new Map<ColumnName, number[]>();
  for (const change of event?.changes ?? []) {
    if (!isRowChange(change) || change.table !== table || change.key !== key) continue;
    if (change.kind === "delete") continue;
    for (const [column, value] of change.kind === "insert" ? change.row : change.patch) {
      const delta = counterDelta(value);
      if (delta !== undefined) found.set(column, [...(found.get(column) ?? []), delta]);
    }
  }
  return found;
};

/** The latest kept increment of one counter cell: what the cell is stamped once a later one is out. */
const latestCount =
  (kept: readonly SyncEvent[], table: TableName, key: RowKey) =>
  (column: ColumnName): Stamp | undefined => {
    let latest: Stamp | undefined;
    for (const event of kept)
      for (const change of event.changes) {
        if (!isRowChange(change) || change.table !== table || change.key !== key) continue;
        if (change.kind === "delete") continue;
        const cells = change.kind === "insert" ? change.row : change.patch;
        if (!cells.has(column)) continue;
        const stamp = eventStamp(event);
        if (latest === undefined || compareStamp(stamp, latest) > 0) latest = stamp;
      }
    return latest;
  };

/**
 * One kept write of a row as a record to join back: its marks, and the cells that are one write
 * whole. A counter's increment and a document's genesis are left out: the row still holds them,
 * and joining an increment again would count it twice.
 */
const keptRecord = (
  event: SyncEvent,
  table: TableName,
  key: RowKey,
  merge: MergeSpec | undefined,
): RowRecord[] => {
  const stamp = eventStamp(event);
  const rules = merge?.get(table);
  const partition = event.partition === undefined ? {} : { partition: event.partition };
  return event.changes.flatMap((change): RowRecord[] => {
    if (!isRowChange(change) || change.table !== table || change.key !== key) return [];
    if (change.kind === "delete") return [{ cells: new Map(), deleteStamp: stamp, ...partition }];
    const cells = new Map<ColumnName, Cell>();
    for (const [column, value] of change.kind === "insert" ? change.row : change.patch) {
      const rule = rules?.get(column);
      if (rule !== "counter" && rule !== "lineage") cells.set(column, { value, stamp });
    }
    return [{ cells, writeStamp: stamp, ...partition }];
  });
};

/**
 * What `blanks` rule out of a device whose log holds `held`: the events the log holds at their
 * ids, the writes they take out of the rows, and the events still held for those rows. `stale`
 * are blanks of writes the log no longer holds and the rows still show: compacted here, or taken
 * as rows from a peer that had folded them. `other` are the events the log holds under a blank's
 * number that are not the write the blank was made from: nothing of theirs is touched.
 */
export function ruledOutFrom(
  held: readonly StoredEvent[],
  blanks: readonly StoredEvent[],
  stale: readonly StoredEvent[],
) {
  const blankAt = new Map(blanks.map((blank) => [blank.event.id, blank.event]));
  const under = held.filter(({ event }) => blankAt.has(event.id) && event.blank === undefined);
  // a blank stands for one write's content: another write under the same number is left alone
  const stands = (entry: StoredEvent): boolean => {
    const blank = blankAt.get(entry.event.id)?.blank;
    return blank !== undefined && blankRulesOut(blank, entry);
  };
  const displaced = under.filter(stands);
  const other = under.filter((entry) => !stands(entry));
  const gone: RuledOut[] = [
    ...stale.map(({ event }) => ruledOut(event)),
    ...displaced.flatMap(({ event }) => {
      const blank = blankAt.get(event.id);
      return blank === undefined ? [] : [ruledOut(blank, event)];
    }),
  ];
  const keys = rowsNamed(gone);
  const out = new Set(displaced.map(({ event }) => event.id));
  const kept = held.filter(
    ({ event }) =>
      !out.has(event.id) &&
      event.blank === undefined &&
      event.changes.some((change) => keys.get(change.table)?.has(change.key) === true),
  );
  return { displaced, other, gone, keys, kept: kept.map(({ event }) => event) };
}

/**
 * `state` with each row the ruled-out writes name as it stands without them: what each stamped
 * is taken out of the record whether or not the log held the write, a counter loses the write's
 * own increment where the write is at hand, and the writes still held for the row are joined
 * back in, so a value one of them had and the ruled-out write replaced is back.
 */
export const withoutWrites = (
  state: State,
  gone: readonly RuledOut[],
  kept: readonly SyncEvent[],
  merge: MergeSpec | undefined,
): State => {
  let next = state;
  for (const [table, set] of rowsNamed(gone)) {
    const records = next.get(table) ?? new Map<RowKey, RowRecord>();
    const rules = merge?.get(table);
    const left = [...set].map((key) => {
      let record = records.get(key);
      for (const write of gone) {
        if (record === undefined || write.rows.get(table)?.has(key) !== true) continue;
        record = recordWithout(record, write.stamp, {
          rules,
          increments: increments(write.event, table, key),
          restamp: latestCount(kept, table, key),
        });
      }
      return [key, record] as const;
    });
    next = new Map(next).set(table, withoutEntries(records, set));
    for (const [key, record] of left)
      if (record !== undefined) next = mergeRecord(next, table, key, record, merge);
    for (const event of kept)
      for (const key of set)
        for (const record of keptRecord(event, table, key, merge))
          next = mergeRecord(next, table, key, record, merge);
  }
  return next;
};

/**
 * `record` as a peer handed it, without what the blanks this device holds rule out: a peer that
 * has not been handed a blank still shows the write, and its record must not bring the write back.
 */
export const withoutBlanked = (
  record: RowRecord,
  stamps: readonly Stamp[],
  rules: ReadonlyMap<ColumnName, CellRule> | undefined,
): RowRecord | undefined => {
  let left: RowRecord | undefined = record;
  for (const stamp of stamps)
    left = left === undefined ? undefined : recordWithout(left, stamp, { rules });
  return left;
};
