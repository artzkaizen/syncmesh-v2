import type { MoveRequest, StoredEvent } from "@syncmesh/engine";
import type {
  ColumnName,
  PartitionKey,
  Procedure,
  RowKey,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";
import type { MovedRows } from "@syncmesh/storage";

import { readMove } from "@syncmesh/engine";
import { recordRow } from "@syncmesh/kernel";
import { isTaggedError } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
import { loadTables, openMovedRows } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

import type { OperatedServer } from "../operations/node.js";

import { asError } from "../errors.js";
import { carry } from "./carry.js";
import { answerLate } from "./late.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label, and the reserved table's own columns and keys are fixed by this module */
const END = "rows.moved" as Procedure;
const ENDED = "ended" as ColumnName;
const requestKey = (id: string) => id as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** How long a row is kept as it stood before it moved, for the edits that were made meanwhile. */
const KEEP = Temporal.Duration.from({ hours: 24 * 30 });

interface Waiting {
  readonly request: MoveRequest;
  readonly from: PartitionKey;
}

/** Whether two requests are about one row. */
const same = (a: MoveRequest, b: MoveRequest): boolean => a.table === b.table && a.key === b.key;

/** The rows a write added to a partition the row they belong with has left. */
function strays({ mesh, schema }: OperatedServer, event: SyncEvent) {
  const { engine } = mesh;
  const { partition } = event;
  const following = new Map(
    schema.entries.flatMap(({ table, follows }) =>
      follows === undefined ? [] : [[table.name, follows] as const],
    ),
  );
  if (partition === undefined || following.size === 0) return Promise.resolve([]);
  return engine.read(() =>
    event.changes.flatMap((change): (readonly [PartitionKey, TableName, RowKey])[] => {
      const rule = following.get(change.table);
      if (rule === undefined || change.kind !== "insert") return [];
      // SAFETY: the column that holds the other row's key, which is text
      const parent = String(change.row.get(rule.column)) as RowKey;
      const to = engine.rowPartition(rule.table, parent);
      const here = engine.rowPartition(change.table, change.key) === partition;
      return to === undefined || to === partition || !here ? [] : [[to, change.table, change.key]];
    }),
  );
}

/**
 * Carries out the requests to move a row (plan/api-redesign.md, 15.7), one at a time and in the
 * order they came: the ones that waited while the server was away first. An edit made where a row
 * no longer is is answered where it is.
 */
export async function openMover(server: OperatedServer): Promise<() => void> {
  const { mesh, driver, log, now, serve, schema, onRefused } = server;
  const moved: MovedRows = await openMovedRows(driver);
  const waiting: Waiting[] = [];

  const end = async ({ request, from }: Waiting, said: string): Promise<void> => {
    await serve(from);
    const written = await mesh.engine.mutate(
      END,
      (tx) => tx.update(RESERVED.moves, requestKey(request.id), new Map([[ENDED, said]])),
      { server: true, partition: from },
    );
    if (written.isErr()) throw asError(written.error);
  };

  const make = async (each: Waiting): Promise<void> => {
    const { request, from } = each;
    if (waiting.some((later) => later !== each && same(later.request, request)))
      return end(each, "replaced");
    if (schema.sealedKinds.has(from.split(":")[0] ?? "")) return end(each, "sealed");
    const { id, to, table, key } = request;
    try {
      const went = await carry(server, moved, { id, from, to }, [[table, key]]);
      await end(each, went ? "moved" : "row-gone");
    } catch (cause) {
      const failed = asError(cause);
      // what the engine refuses it refuses again; anything else is tried at the next start
      if (!isTaggedError(failed) || failed._tag === "StoreFailure") throw failed;
      await end(each, failed._tag);
    }
  };

  let order: Promise<void> = Promise.resolve();
  const inOrder = (work: () => Promise<void>): void => {
    order = order
      .then(work)
      .catch((cause: unknown) =>
        log.warn("storage.notice", "a row could not be moved to another partition", { cause }),
      );
  };
  const ask = (each: Waiting): void => {
    waiting.push(each);
    inOrder(async () => {
      try {
        await make(each);
      } finally {
        waiting.splice(waiting.indexOf(each), 1);
      }
    });
  };

  const took = (entries: readonly StoredEvent[]): void => {
    for (const { event } of entries) {
      const { partition } = event;
      if (partition === undefined) continue;
      for (const change of event.changes) {
        const request =
          change.table === RESERVED.moves && change.kind === "insert"
            ? readMove(change.row)
            : undefined;
        if (request !== undefined && request.ended === undefined) ask({ request, from: partition });
      }
      if (event.peerId === mesh.engine.peerId && event.user === undefined) continue;
      inOrder(async () => {
        for (const [to, table, key] of await strays(server, event))
          await carry(server, moved, { id: `${event.id}/${key}`, from: partition, to }, [
            [table, key],
          ]);
      });
    }
  };

  await moved.forget({ before: now().subtract(KEEP).epochMilliseconds });
  for (const { record } of (await loadTables(driver, [RESERVED.moves])).unwrap()) {
    const request = readMove(recordRow(record));
    if (request !== undefined && request.ended === undefined && record.partition !== undefined)
      ask({ request, from: record.partition });
  }
  const offStored = mesh.engine.onStored(took);
  const offRefused = onRefused(({ entry: { event }, tag }) => {
    if (tag === "WrongPartition") inOrder(() => answerLate(server, moved, event));
  });
  return () => {
    offStored();
    offRefused();
  };
}
