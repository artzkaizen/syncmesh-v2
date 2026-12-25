import type { StoredEvent } from "@syncmesh/engine";
import type { ColumnName, PartitionKey, Procedure, RowKey, TableName } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import { applyChange, emptyState, eventStamp, readRow } from "@syncmesh/kernel";
import { issueBlank } from "@syncmesh/wire";

import type { OperatedServer } from "../operations/node.js";

import { asError } from "../errors.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
const UNDO = "rows.unforged" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** What somebody wrote to one row: whether they made it, and which columns they set. */
interface Touched {
  readonly table: TableName;
  readonly key: RowKey;
  readonly partition: PartitionKey | undefined;
  readonly columns: Set<ColumnName>;
}

const rowsTouched = (forged: readonly StoredEvent[]): readonly Touched[] => {
  const rows = new Map<string, Touched>();
  for (const { event } of forged)
    for (const change of event.changes) {
      const { table, key } = change;
      if (String(table).startsWith("_")) continue;
      const at = `${table}\u0000${key}`;
      const row = rows.get(at) ?? { table, key, partition: event.partition, columns: new Set() };
      rows.set(at, row);
      const cells =
        change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : [];
      for (const [column] of cells) row.columns.add(column);
    }
  return [...rows.values()];
};

/**
 * Rules out, after a theft, every write this server took since a time from a device it never let
 * in: whoever had the stolen key could sign access for one. Each row it touched is put back, as
 * the server's own write, to what everybody else's writes left it at. Answers how many it ruled out.
 */
export async function dropForged(
  { mesh, signer, log, serve }: Pick<OperatedServer, "mesh" | "signer" | "log" | "serve">,
  since: Temporal.Instant,
): Promise<number> {
  const { engine, grants } = mesh;
  const held = (await engine.eventsSince(new Map())).unwrap();
  const isForged = ({ event }: StoredEvent): boolean =>
    event.blank === undefined &&
    event.hlc[0].epochMilliseconds >= since.epochMilliseconds &&
    event.peerId !== engine.peerId &&
    // the server's own earlier keys are signed for again with every other access it gave
    grants.latest(event.peerId) === undefined;
  const forged = held.filter(isForged);
  if (forged.length === 0) return 0;
  const ruling = { reason: "refused", tag: "access" } as const;
  const blanks = forged.map(({ event, core }) => issueBlank(signer, event, ruling, core));
  (
    await engine.receiveJudged(blanks.map(({ event, core, sig }) => ({ event, core, sig })))
  ).unwrap();

  const rows = rowsTouched(forged);
  const named = new Set(rows.map(({ table, key }) => `${table}\u0000${key}`));
  let left = emptyState();
  for (const { event } of held.filter((entry) => !isForged(entry)))
    for (const change of event.changes)
      if (change.kind !== "unknown" && named.has(`${change.table}\u0000${change.key}`))
        left = applyChange(left, change, eventStamp(event), undefined, event.partition);
  for (const partition of new Set(rows.map((row) => row.partition))) {
    if (partition !== undefined) await serve(partition);
    const written = await engine.mutate(
      UNDO,
      (tx) => {
        for (const { table, key, columns } of rows.filter((row) => row.partition === partition)) {
          const row = readRow(left, table, key);
          // nobody else wrote it: it is there because of them
          if (row === undefined) tx.delete(table, key);
          else tx.update(table, key, new Map([...row].filter(([column]) => columns.has(column))));
        }
      },
      { server: true, ...(partition !== undefined && { partition }) },
    );
    if (written.isErr()) throw asError(written.error);
  }
  log.warn("auth.key", "writes by devices this server never let in were ruled out after a theft", {
    fields: { writes: forged.length },
  });
  return forged.length;
}
