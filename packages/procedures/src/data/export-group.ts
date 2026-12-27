import type { Mesh } from "@syncmesh/client";
import type { PartitionKey, RowKey } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { readStanding } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";
import type { GroupDocument, GroupRow, GroupRows } from "./group-bytes.js";

import { asError } from "../errors.js";

/** Every row of one partition as this device's own tables hold it, and each document of one. */
export async function readGroup(
  {
    schema,
    driver,
    mesh,
  }: {
    readonly schema: Pick<OperatedServer["schema"], "entries" | "docs">;
    readonly driver: SqlDriver;
    readonly mesh: Pick<Mesh, "docs">;
  },
  partition: PartitionKey,
): Promise<ResultType<Pick<GroupRows, "tables" | "documents">, Error>> {
  const tables: Record<string, readonly GroupRow[]> = {};
  const documents: GroupDocument[] = [];
  const kind = partition.slice(0, partition.indexOf(":"));
  for (const entry of schema.entries.filter((each) => each.partition === kind)) {
    const { name } = entry.table;
    const standing = await readStanding(driver, entry, { partition });
    if (standing.isErr()) return Result.err(asError(standing.error));
    if (standing.value.length === 0) continue;
    tables[name] = standing.value.map(({ key, row }) => [key, row]);
    for (const { column } of schema.docs?.get(name) ?? [])
      for (const { key } of standing.value) {
        // SAFETY: a row's key is its own text
        const address = { table: name, key: key as RowKey, column };
        const snapshot = await mesh.docs?.snapshot(address);
        // a document nobody opened has nothing to hand over
        if (snapshot?.isOk() === true)
          documents.push({ table: name, key, column, snapshot: snapshot.value });
      }
  }
  return Result.ok({ tables, documents });
}
