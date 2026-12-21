import type { Cell, ColumnName, RowRecord } from "./record.js";

import { compareStamp, type Stamp } from "./stamp.js";

const later = (a: Stamp | undefined, b: Stamp): Stamp =>
  a === undefined || compareStamp(b, a) > 0 ? b : a;

/**
 * `record` without what the write stamped `stamp` left in it: every cell that write set, and its
 * write or delete mark. What a device does to a row when the write is blanked
 * (plan/api-redesign.md, 15.17 row 11): a cell carries the stamp of the write that set it, so the
 * write's own values can be told from every other's.
 *
 * A value the write overwrote is not put back: it is no longer in the record. Joining the row as
 * its other writes left it, afterwards, is what restores it.
 *
 * @returns `undefined` when nothing of the record is left.
 */
export function recordWithout(record: RowRecord, stamp: Stamp): RowRecord | undefined {
  const mine = (other: Stamp | undefined): boolean =>
    other !== undefined && compareStamp(other, stamp) === 0;
  const cells = new Map<ColumnName, Cell>();
  let written: Stamp | undefined = mine(record.writeStamp) ? undefined : record.writeStamp;
  for (const [column, cell] of record.cells) {
    if (mine(cell.stamp)) continue;
    cells.set(column, cell);
    // the write mark was this write's: the latest write left is the latest cell left
    if (mine(record.writeStamp)) written = later(written, cell.stamp);
  }
  const deleted = mine(record.deleteStamp) ? undefined : record.deleteStamp;
  if (cells.size === 0 && written === undefined && deleted === undefined) return undefined;
  return {
    cells,
    ...(written !== undefined && { writeStamp: written }),
    ...(deleted !== undefined && { deleteStamp: deleted }),
    ...(record.partition !== undefined && { partition: record.partition }),
  };
}
