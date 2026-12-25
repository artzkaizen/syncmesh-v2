import type { StoredEvent } from "@syncmesh/engine";
import type { Procedure, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";

import type { OperatedServer } from "../operations/node.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
const ORPHAN = "rows.orphan" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/**
 * Deletes a row that arrives after the one it belongs with was deleted (`follows`): a block added
 * by a device that had not heard its page was gone.
 */
export function followParents({ mesh, schema, log }: OperatedServer): () => void {
  const following = new Map(
    schema.entries.flatMap(({ table, follows }) =>
      follows === undefined ? [] : [[table.name, follows] as const],
    ),
  );
  if (following.size === 0) return () => undefined;
  const { engine } = mesh;
  /** The rows of one write whose parent is gone here. */
  const orphans = (event: SyncEvent): Promise<readonly (readonly [TableName, RowKey])[]> =>
    engine.read(() =>
      event.changes.flatMap((change) => {
        const rule = following.get(change.table);
        if (rule === undefined || change.kind !== "insert") return [];
        // SAFETY: the column that holds the other row's key, which is text
        const parent = String(change.row.get(rule.column)) as RowKey;
        const gone = engine.deletedAt(rule.table, parent) !== undefined;
        return gone && engine.row(change.table, change.key) !== undefined
          ? [[change.table, change.key] as const]
          : [];
      }),
    );
  let order: Promise<void> = Promise.resolve();
  const look = async (entries: readonly StoredEvent[]): Promise<void> => {
    for (const { event } of entries) {
      const found = await orphans(event);
      if (found.length === 0) continue;
      const { partition } = event;
      const gone = await engine.mutate(
        ORPHAN,
        (tx) => {
          for (const [table, key] of found) tx.delete(table, key);
        },
        { server: true, ...(partition !== undefined && { partition }) },
      );
      if (gone.isErr()) throw gone.error;
    }
  };
  return engine.onStored((entries) => {
    order = order
      .then(() => look(entries))
      .catch((cause: unknown) =>
        log.warn("storage.notice", "a row whose parent is gone could not be taken away", { cause }),
      );
  });
}
