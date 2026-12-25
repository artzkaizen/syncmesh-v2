import type { DocAddress } from "@syncmesh/engine";
import type { PartitionKey, RowRecord, TableName } from "@syncmesh/kernel";

import { StoreFailure, docRow } from "@syncmesh/engine";
import { getRecord } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { DocsEngine } from "./materialise.js";

/**
 * A document's row where the engine may not hold it in memory (`EngineOptions.rows`): read by
 * key for one question, or kept for as long as a replica of the document is open.
 *
 * @module
 */

type RowAddress = Pick<DocAddress, "table" | "key">;

/** The record of the row `address` names, read by its key. */
export const rowRecord = (
  engine: Pick<DocsEngine, "state" | "read">,
  address: RowAddress,
): Promise<RowRecord | undefined> =>
  engine.read(() => getRecord(engine.state(), address.table, address.key), docRow(address));

/** The partition the row of `address` is in, read by its key. */
export const rowPartition = (
  engine: Pick<DocsEngine, "state" | "read">,
  address: RowAddress,
): Promise<PartitionKey | undefined> =>
  rowRecord(engine, address).then((record) => record?.partition);

/**
 * Runs `load` with the row of `address` kept in the engine's memory, and keeps it there after a
 * load that succeeded, until what it loaded is stopped. A fold is delivered to an open replica
 * from code that cannot wait for a read of its row.
 */
export async function withHeldRow<T extends { readonly stop: () => void }, E>(
  engine: Pick<DocsEngine, "holdRows">,
  address: DocAddress,
  load: () => Promise<Result<T, E>>,
): Promise<Result<T, E | StoreFailure>> {
  const held = await Result.tryPromise({
    try: () => engine.holdRows(docRow(address)),
    catch: (cause) =>
      cause instanceof StoreFailure
        ? cause
        : new StoreFailure({ message: "the document's row could not be read", cause }),
  });
  if (held.isErr()) return Result.err(held.error);
  const release = held.value;
  const loaded = await load();
  if (loaded.isErr()) release();
  else {
    const { stop } = loaded.value;
    const stopped = () => {
      stop();
      release();
    };
    Object.assign(loaded.value, { stop: stopped });
  }
  return loaded;
}

/**
 * Every row a rederive of everything names. An engine that holds its tables walks them, at
 * once; one that loads rows on demand names its documents by their heads, since a row with no
 * document has nothing to derive from.
 */
export function derivableRows(
  engine: Pick<DocsEngine, "state" | "docHeads" | "~rows">,
  tables: Iterable<TableName>,
): readonly RowAddress[] | Promise<readonly RowAddress[]> {
  if (engine["~rows"] !== undefined) return engine.docHeads().then((heads) => heads.unwrapOr([]));
  return [...tables].flatMap((table) =>
    [...(engine.state().get(table)?.keys() ?? [])].map((key) => ({ table, key })),
  );
}
