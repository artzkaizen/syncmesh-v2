import type { StoreFailure } from "@syncmesh/engine";
import type { Change, PartitionKey, Procedure } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Table } from "@syncmesh/schema";
import type { UnadoptedRow } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { openUnadopted } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";

import { asError } from "../errors.js";

/** How many rows one event of adoption carries at most. */
const ROWS = 500;

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
const ADOPT = "rows.adopt" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** What a table holds that no event has carried. */
export interface AdoptionCount {
  readonly table: string;
  readonly rows: number;
  /** Rows whose partition column is empty: left alone, and a write to one is refused. */
  readonly unplaced: number;
}

/** The tables whose rows sync: a table served in pages is read from the database as it stands. */
export const adoptable = (schema: OperatedServer["schema"]): readonly Table[] =>
  schema.entries
    .filter((entry) => entry.sync !== "window" && entry.partition !== "local")
    .map((entry) => entry.table)
    .filter((table) => table.partitionColumn !== undefined);

/** What adoption would do, with nothing done. */
export async function countUnadopted(
  server: Pick<OperatedServer, "driver" | "schema">,
): Promise<ResultType<readonly AdoptionCount[], StoreFailure>> {
  const rows = openUnadopted(server.driver);
  const counts: AdoptionCount[] = [];
  for (const table of adoptable(server.schema)) {
    const counted = await rows.count(table);
    if (counted.isErr()) return Result.err(counted.error);
    counts.push({ table: String(table.name), ...counted.value });
  }
  return Result.ok(counts);
}

const byPartition = (
  rows: readonly UnadoptedRow[],
): ReadonlyMap<PartitionKey | undefined, readonly Change[]> => {
  const groups = new Map<PartitionKey | undefined, Change[]>();
  for (const { partition, change } of rows)
    groups.set(partition, [...(groups.get(partition) ?? []), change]);
  return groups;
};

/** Writes one batch of a table's rows as inserts the server signs, an event for each partition. */
async function adoptBatch(server: OperatedServer, rows: readonly UnadoptedRow[]): Promise<void> {
  for (const [partition, changes] of byPartition(rows)) {
    if (partition !== undefined) await server.serve(partition);
    const written = await server.mesh.engine.mutate(
      ADOPT,
      (tx) => {
        for (const change of changes)
          if (change.kind === "insert") tx.insert(change.table, change.key, change.row);
      },
      { server: true, recorded: true, ...(partition !== undefined && { partition }) },
    );
    if (written.isErr()) throw asError(written.error);
  }
}

/**
 * Takes in the rows that were in the app's tables before syncmesh (plan/api-redesign.md, 15.6):
 * each becomes an insert the server signs, so every device receives it like any other. It runs
 * before the server answers anybody: a write to a row nothing has a record of would otherwise
 * be written as if it had no other column. A row already taken in is never read again, so a start
 * that was stopped half way goes on where it was.
 */
export async function adoptRows(server: OperatedServer): Promise<void> {
  const { log } = server;
  const counted = (await countUnadopted(server)).unwrap();
  const rows = openUnadopted(server.driver);
  for (const { table: name, rows: held, unplaced } of counted) {
    const table = adoptable(server.schema).find((each) => String(each.name) === name);
    if (table === undefined || held === 0) continue;
    if (unplaced > 0)
      log.warn(
        "storage.notice",
        `${name}: ${String(unplaced)} row(s) name no partition and are left alone: fill in the column that says which one each is in`,
      );
    const total = held - unplaced;
    if (total === 0) continue;
    log.info("storage.notice", `${name}: taking in ${String(total)} row(s) that were there before`);
    let done = 0;
    for (;;) {
      const batch = (await rows.next(table, ROWS)).unwrap();
      if (batch.length === 0) break;
      await adoptBatch(server, batch);
      done += batch.length;
      if (done % (ROWS * 20) === 0)
        log.info(
          "storage.notice",
          `${name}: ${String(Math.floor((done / total) * 100))}% taken in`,
        );
    }
  }
}
