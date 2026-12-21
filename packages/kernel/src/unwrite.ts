import type { Cell, CellValue, ColumnName, RowRecord } from "./record.js";

import { readLineageCell, writeCell } from "./lineage-cell.js";
import { type CellRule } from "./lineage.js";
import { compareStamp, type Stamp } from "./stamp.js";
import { withoutIncrement } from "./strategy.js";

const later = (a: Stamp | undefined, b: Stamp): Stamp =>
  a === undefined || compareStamp(b, a) > 0 ? b : a;

/** What {@link recordWithout} is told of the write it takes out, beyond its stamp. */
export interface Unwritten {
  /** Per column, the rule its cell joins by; absent is `lww`. */
  readonly rules?: ReadonlyMap<ColumnName, CellRule> | undefined;
  /** The write's own increments by counter column, when the write itself is at hand. */
  readonly increments?: ReadonlyMap<ColumnName, readonly number[]> | undefined;
  /** The latest write left in a counter cell the write was the latest of; absent when unknown. */
  readonly restamp?: ((column: ColumnName) => Stamp | undefined) | undefined;
}

/** A lineage cell without the genesis stamped `stamp`; `undefined` when none is left. */
const withoutGenesis = (cell: Cell, stamp: Stamp): Cell | undefined => {
  const { geneses, settled } = readLineageCell(cell.value);
  const left = geneses.filter((genesis) => compareStamp(genesis.stamp, stamp) !== 0);
  if (left.length === geneses.length) return cell;
  if (left.length === 0 && settled === undefined) return undefined;
  const latest = left.reduce<Stamp | undefined>((held, g) => later(held, g.stamp), settled?.stamp);
  return { value: writeCell(left, settled), stamp: latest ?? cell.stamp };
};

/** Whether a counter cell's value holds no total at all. */
const emptyTotals = (value: CellValue): boolean => {
  /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- a counter cell in normal form is an object of two maps */
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return true;
  // SAFETY: a counter cell in normal form is `{ p, n }`, each a map of totals
  const { p, n } = value as { readonly p?: object; readonly n?: object };
  return Object.keys(p ?? {}).length === 0 && Object.keys(n ?? {}).length === 0;
};

/**
 * A counter cell without one write's increment: the author's total goes down by it, and the
 * cell's stamp becomes the latest write left when the write was the latest.
 */
const withoutCount = (
  cell: Cell,
  column: ColumnName,
  stamp: Stamp,
  told: Unwritten,
): Cell | undefined => {
  let { value } = cell;
  for (const delta of told.increments?.get(column) ?? [])
    value = withoutIncrement(value, String(stamp.peer), delta);
  if (compareStamp(cell.stamp, stamp) !== 0) return { value, stamp: cell.stamp };
  const latest = told.restamp?.(column);
  if (latest === undefined && emptyTotals(value)) return undefined;
  return { value, stamp: latest ?? cell.stamp };
};

/** A record of these cells and marks, each mark and the partition present only where it is held. */
const marked = (
  cells: ReadonlyMap<ColumnName, Cell>,
  writeStamp: Stamp | undefined,
  deleteStamp: Stamp | undefined,
  partition: RowRecord["partition"],
): RowRecord => ({
  cells,
  ...(writeStamp !== undefined && { writeStamp }),
  ...(deleteStamp !== undefined && { deleteStamp }),
  ...(partition !== undefined && { partition }),
});

/** One cell without what the write stamped `stamp` left in it; `undefined` when nothing is left. */
const cellWithout = (
  cell: Cell,
  column: ColumnName,
  stamp: Stamp,
  told: Unwritten,
): Cell | undefined => {
  const rule = told.rules?.get(column);
  if (rule === "counter") return withoutCount(cell, column, stamp, told);
  if (rule === "lineage") return withoutGenesis(cell, stamp);
  return compareStamp(cell.stamp, stamp) === 0 ? undefined : cell;
};

/**
 * `record` without what the write stamped `stamp` left in it: every cell that write set, and its
 * write or delete mark. What a device does to a row when the write is blanked
 * (plan/api-redesign.md, 15.17 row 11): a cell carries the stamp of the write that set it, so the
 * write's own values can be told from every other's.
 *
 * A cell that is one value joined from many writes is not dropped whole: a counter loses the
 * write's own increment ({@link Unwritten.increments}), and a lineage cell the genesis the write
 * made. A value the write overwrote is not put back: it is no longer in the record. Joining the
 * row as its other writes left it, afterwards, is what restores it.
 *
 * @returns `undefined` when nothing of the record is left.
 */
export function recordWithout(
  record: RowRecord,
  stamp: Stamp,
  told: Unwritten = {},
): RowRecord | undefined {
  const mine = (other: Stamp | undefined): boolean =>
    other !== undefined && compareStamp(other, stamp) === 0;
  const cells = new Map<ColumnName, Cell>();
  const wrote = mine(record.writeStamp);
  let written: Stamp | undefined = wrote ? undefined : record.writeStamp;
  for (const [column, cell] of record.cells) {
    const left = cellWithout(cell, column, stamp, told);
    if (left === undefined) continue;
    cells.set(column, left);
    // the write mark was this write's: the latest write left is the latest cell left
    if (wrote && told.rules?.get(column) !== "lineage" && !mine(left.stamp))
      written = later(written, left.stamp);
  }
  const deleted = mine(record.deleteStamp) ? undefined : record.deleteStamp;
  if (cells.size === 0 && written === undefined && deleted === undefined) return undefined;
  return marked(cells, written, deleted, record.partition);
}
