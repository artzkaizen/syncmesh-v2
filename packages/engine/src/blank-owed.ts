import type {
  CellValue,
  KeyedRecord,
  MergeSpec,
  PeerId,
  RowKey,
  State,
  TableName,
} from "@syncmesh/kernel";

import { getRecord, jsonObject, withEntry, withoutEntries } from "@syncmesh/kernel";

import type { RuledOut } from "./blank-rows.js";

const rowId = (table: TableName, key: RowKey) => `${table}\u0000${key}`;

/** One side of a counter cell's value, `p` or `n`: each author's total, or none for any other shape. */
const totals = (value: CellValue, side: "p" | "n") => jsonObject(jsonObject(value)?.[side]) ?? {};

/** Whether a counter cell's value holds a total for `author`, up or down. */
const counts = (value: CellValue, author: PeerId): boolean =>
  Object.hasOwn(totals(value, "p"), author) || Object.hasOwn(totals(value, "n"), author);

/** A counter cell's value without the totals of `authors`. */
const withoutAuthors = (value: CellValue, authors: ReadonlySet<PeerId>) => {
  const side = (name: "p" | "n") =>
    Object.fromEntries(
      Object.entries(totals(value, name)).filter(
        // SAFETY: a total is keyed by the peer id that made it
        ([author]) => !authors.has(author as PeerId),
      ),
    );
  return { p: side("p"), n: side("n") };
};

/**
 * The counter totals this device owes to the key holder's record (plan/api-redesign.md, 15.0
 * part 3): a blank ruled out a write the log no longer held, so its increment could not be taken
 * back out of its author's total. Kept while the engine runs; the key holder's rows for the
 * blank settle it.
 */
export function owedTotals() {
  const owed = new Map<string, Set<PeerId>>();
  return {
    /** Notes each row of `gone` whose write is not at hand and whose author a counter counts. */
    note: (state: State, gone: readonly RuledOut[], merge: MergeSpec | undefined): void => {
      for (const write of gone) {
        if (write.event !== undefined) continue;
        for (const [table, keys] of write.rows) {
          const rules = merge?.get(table);
          for (const key of keys) {
            const record = getRecord(state, table, key);
            const counted = [...(record?.cells ?? [])].some(
              ([column, cell]) =>
                rules?.get(column) === "counter" && counts(cell.value, write.stamp.peer),
            );
            if (!counted) continue;
            const id = rowId(table, key);
            owed.set(id, (owed.get(id) ?? new Set()).add(write.stamp.peer));
          }
        }
      }
    },
    /** The authors whose totals one row owes, forgotten once read. */
    settle: (table: TableName, key: RowKey): ReadonlySet<PeerId> | undefined => {
      const id = rowId(table, key);
      const authors = owed.get(id);
      owed.delete(id);
      return authors;
    },
  };
}

/**
 * `state` with every owed total of the rows in `rows` dropped: what the key holder's record then
 * joins is its own total for that author, and not the larger one that still counted the write.
 */
export function withoutOwed(
  state: State,
  rows: readonly KeyedRecord[],
  owed: ReturnType<typeof owedTotals>,
  merge: MergeSpec | undefined,
): State {
  let next = state;
  for (const { table, key } of rows) {
    const authors = owed.settle(table, key);
    const records = next.get(table);
    const record = records?.get(key);
    if (authors === undefined || records === undefined || record === undefined) continue;
    let { cells } = record;
    for (const [column, cell] of record.cells) {
      if (merge?.get(table)?.get(column) !== "counter") continue;
      const value = withoutAuthors(cell.value, authors);
      const empty = Object.keys(value.p).length + Object.keys(value.n).length === 0;
      cells = empty
        ? withoutEntries(cells, new Set([column]))
        : withEntry(cells, column, { ...cell, value });
    }
    next = withEntry(next, table, withEntry(records, key, { ...record, cells }));
  }
  return next;
}
