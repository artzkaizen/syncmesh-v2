import type { StoreFailure } from "@syncmesh/engine";
import type { CellValue, PartitionKey } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SchemaEntry } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";
import { readStanding } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";

/** Whose rows, or which partition's: what an export or an erasure is about. */
export type Subject = { readonly user: string } | { readonly partition: PartitionKey };

/** One exported row: its columns by the names the schema gives them, and the partition it is in. */
export interface ExportedRow {
  readonly key: string;
  readonly partition: string | undefined;
  readonly row: Readonly<Record<string, CellValue>>;
}

/** Every row an export found, by table. A table with none is not named. */
export type Exported = Readonly<Record<string, readonly ExportedRow[]>>;

/** The tables that say which rows are a user's; asked about a partition, every one that has rows there. */
export const subjectEntries = (
  schema: OperatedServer["schema"],
  about: Subject,
): readonly SchemaEntry[] =>
  schema.entries.filter((entry) =>
    "user" in about ? entry.userData !== undefined || entry.partition === "user" : true,
  );

/**
 * The rows that are one user's, by each table's `userData` and their own `personal` rows, or every
 * row of one partition: what a request to see one's data is answered with.
 */
export async function exportRows(
  server: OperatedServer,
  about: Subject,
): Promise<ResultType<Exported, StoreFailure>> {
  const found: Record<string, readonly ExportedRow[]> = {};
  for (const entry of subjectEntries(server.schema, about)) {
    const rows = await readStanding(server.driver, entry, about);
    if (rows.isErr()) return Result.err(rows.error);
    if (rows.value.length > 0) found[String(entry.table.name)] = rows.value;
  }
  return Result.ok(found);
}
