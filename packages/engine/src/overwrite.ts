import type { CellValue, Change, ColumnName, Row, RowRecord, Stamp } from "@syncmesh/kernel";

import { compareStamp } from "@syncmesh/kernel";

import type { ProbeEvent } from "./validate.js";

/** The stamp the merge gives the event's cells; a probe has none yet, and will be the newest. */
export const eventStamp = (event: ProbeEvent): Stamp | undefined =>
  event.hlc === undefined ? undefined : { hlc: event.hlc, peer: event.peerId };

/** Two cells hold the same value: bytes by content, JSON by its text. */
const sameCell = (a: CellValue | undefined, b: CellValue | undefined): boolean => {
  if (a instanceof Uint8Array || b instanceof Uint8Array)
    return (
      a instanceof Uint8Array &&
      b instanceof Uint8Array &&
      a.length === b.length &&
      a.every((x, i) => x === b[i])
    );
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
};

/**
 * An insert whose key is already held is an overwrite: the merge lets its cells replace the stored
 * ones, so it is judged as the update it amounts to, too. The `update` rule sees the stored row and,
 * as the patch, only the cells the insert would change. Without this a device that never caught up
 * could insert a fixed-id row over one the update rule protects (a draft over a sent invoice) and pass
 * any rule, because the insert rule reads the incoming row first. An insert repeating the stored
 * cells changes nothing and is allowed (a device re-sending a row it was given).
 *
 * **"Would change" is the merge's answer, not a comparison of values** (cos-odb.60). A cell the
 * stored row does not hold is filled, not replaced; a stored cell stamped after the insert keeps its
 * value whatever the insert says. A relay pages its log by author, so a device can fold the
 * authority's later update before the insert that made the row: judged by values, that insert was
 * an edit of a sent invoice and the row's own creation was refused. Judged by the merge it changes
 * nothing, on every peer alike, whichever order the two arrived in. Where the lookup cannot say
 * how a cell is stamped (a row an earlier event in the same batch wrote) the cell counts as changed.
 */
export function overwritten(
  change: Change,
  stored: Row | undefined,
  merge: { readonly record: RowRecord | undefined; readonly stamp: Stamp | undefined },
): Row | undefined {
  if (change.kind !== "insert" || stored === undefined) return undefined;
  const replaces = (column: ColumnName, value: CellValue): boolean => {
    if (!stored.has(column) || sameCell(value, stored.get(column))) return false;
    const held = merge.record?.cells.get(column)?.stamp;
    return held === undefined || merge.stamp === undefined || compareStamp(merge.stamp, held) > 0;
  };
  const changed = new Map([...change.row].filter(([column, value]) => replaces(column, value)));
  return changed.size === 0 ? undefined : changed;
}
