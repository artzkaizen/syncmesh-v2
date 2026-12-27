import type { RowWrite } from "@syncmesh/engine";
import type {
  Change,
  PartitionKey,
  Procedure,
  Row,
  RowRecord,
  Stamp,
  SyncEvent,
} from "@syncmesh/kernel";
import type { MovedRows } from "@syncmesh/storage";

import { compareStamp, counterDelta, eventStamp, isVisible } from "@syncmesh/kernel";
import { loadRows } from "@syncmesh/storage";
import { grantIn, partitionPrincipal } from "@syncmesh/wire";

import type { OperatedServer } from "../operations/node.js";

import { writeKeys } from "../duties/collect.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
const LATE = "rows.late" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const later = (a: Stamp, b: Stamp | undefined): boolean =>
  b === undefined || compareStamp(a, b) > 0;

/** What of a late edit is newer than the row as it stands, where a move stamped every value again. */
const newer = (
  patch: Row,
  at: Stamp,
  now: RowRecord,
  before: RowRecord | undefined,
  server: Stamp["peer"],
): Row =>
  new Map(
    [...patch].filter(([column, value]) => {
      if (counterDelta(value) !== undefined) return true;
      const cell = now.cells.get(column);
      // a value the server wrote as the row arrived is as old as it was before the row left
      const held = cell?.stamp.peer === server ? (before?.cells.get(column) ?? cell) : cell;
      return later(at, held?.stamp);
    }),
  );

/** One late change as it is made where the row now is; nothing where nothing of it still counts. */
const again = (
  change: Change,
  at: Stamp,
  { record }: RowWrite,
  before: RowRecord | undefined,
  server: Stamp["peer"],
): Change | undefined => {
  const { table, key } = change;
  if (change.kind === "delete")
    return later(at, before?.writeStamp) && record.writeStamp?.peer === server
      ? { kind: "delete", table, key }
      : undefined;
  if (change.kind !== "update" && change.kind !== "insert") return undefined;
  const patch = newer(
    change.kind === "update" ? change.patch : change.row,
    at,
    record,
    before,
    server,
  );
  return patch.size === 0 ? undefined : { kind: "update", table, key, patch };
};

/**
 * Makes an edit that was refused because its row had moved again where the row is now, for
 * whoever made it and under the rules there. What was written since is left. Where its author may
 * not write there, or it changed a document, the refusal they were told of stands.
 */
export async function answerLate(
  { mesh, driver, serve }: OperatedServer,
  moved: MovedRows,
  event: SyncEvent,
): Promise<void> {
  const { engine, grants } = mesh;
  const at = eventStamp(event);
  const places = new Map<PartitionKey, Change[]>();
  for (const change of event.changes) {
    const [row] = (await loadRows(driver, writeKeys([[change.table, [change.key]]]))).unwrap();
    const to = row?.record.partition;
    const before = await moved.row(change.table, change.key);
    // a row that never moved is refused for another reason than a move
    if (row === undefined || to === undefined || before === undefined) continue;
    if (to === event.partition || !isVisible(row.record)) continue;
    const made = again(change, at, row, before.record, engine.peerId);
    if (made !== undefined) places.set(to, [...(places.get(to) ?? []), made]);
  }
  for (const [to, changes] of places) {
    const held = grants.latest(event.peerId);
    const grant = held && grantIn(held, to);
    if (grant?.entries.get(to) === undefined) continue;
    const { account, role, claims } = partitionPrincipal(grant, to);
    await serve(to);
    // refused by the rules there, it stays refused: its author has been told
    await engine.mutate(
      LATE,
      (tx) => {
        for (const change of changes)
          if (change.kind === "update") tx.update(change.table, change.key, change.patch);
          else tx.delete(change.table, change.key);
      },
      {
        partition: to,
        user: role === undefined ? { id: account, claims } : { id: account, role, claims },
      },
    );
  }
}
