import type { PartitionKey, Row, RowKey, Stamp, State, TableName } from "@syncmesh/kernel";

import { getRecord, readRow, readRowsIn } from "@syncmesh/kernel";

import type { OnDemandRows } from "./on-demand.js";
import type { WriteKeys } from "./state-store.js";
import type { StateLookup } from "./validate.js";

import { deleteStamp } from "./tombstones.js";

/**
 * What an engine answers about the rows it holds, read from its folded state as it stands.
 *
 * @module
 */

/** The engine's reads of its own rows. */
export interface RowReadApi {
  readonly state: () => State;
  /** The row's current values, or `undefined` when it is absent or deleted. */
  readonly row: (table: TableName, key: RowKey) => Row | undefined;
  /** The visible rows of `table` that belong to `partition`. */
  readonly rowsIn: (table: TableName, partition: PartitionKey) => ReadonlyMap<RowKey, Row>;
  /**
   * The delete that is currently hiding the row — `undefined` for a row that is visible, and for
   * one this device has never held.
   *
   * The named way to ask a question the row reads cannot answer. A tombstoned record leaves every
   * read above it — {@link RowReadApi.rowsIn}, {@link RowReadApi.row}, and the app's own tables,
   * which the storage projection hard-deletes from — so *deleted* and *never heard of* arrive at a
   * screen as the same empty answer, and a detail view has no way to tell them apart. The record
   * itself is kept regardless, because a concurrent edit has to be able to beat the delete
   * (RFC-0014 §1), so the fact was always here; what was missing was a name for it.
   *
   * The stamp rather than a boolean, because it is what the kernel holds and both halves are real:
   * the peer is the **device** that deleted the row and the HLC is that device's clock. Neither is
   * an account and neither is this device's wall time, so what a screen can honestly draw from
   * this is that the row was deleted — the rest wants the event log to join against.
   */
  readonly deletedAt: (table: TableName, key: RowKey) => Stamp | undefined;
  /**
   * Runs a read of this engine's rows where the engine may not hold them in memory
   * (`EngineOptions.rows`): each row `fn` reads and the engine does not hold is loaded, and `fn`
   * is run again. `fn` may run more than once, so it only reads. On an engine that holds every
   * row it runs `fn` once. `rows` names rows `fn` is known to read, loaded first in one read.
   */
  readonly read: <T>(fn: () => T | Promise<T>, rows?: WriteKeys) => Promise<T>;
  /**
   * Keeps `rows` in memory until the release it answers with is called, where the engine may not
   * hold them (`EngineOptions.rows`): what an open document does for the row it is a column of,
   * so code that cannot wait for a read still reads that row. On an engine that holds every row
   * the release does nothing.
   *
   * @throws {StoreFailure} When the rows cannot be read.
   */
  readonly holdRows: (rows: WriteKeys) => Promise<() => void>;
  /** The partition the row was first written in; `undefined` when absent or in none. */
  readonly rowPartition: (table: TableName, key: RowKey) => PartitionKey | undefined;
}

/** The row reads over one engine's state. */
export const createRowReads = (
  getState: () => State,
  onDemand?: Pick<OnDemandRows, "read" | "hold">,
) =>
  ({
    state: getState,
    read: async (fn, rows) => {
      if (onDemand === undefined) return fn();
      const release = rows === undefined ? undefined : await onDemand.hold(rows);
      try {
        return await onDemand.read(fn);
      } finally {
        release?.();
      }
    },
    holdRows: (rows) => onDemand?.hold(rows) ?? Promise.resolve(() => undefined),
    rowPartition: (table, key) => getRecord(getState(), table, key)?.partition,
    row: (table, key) => readRow(getState(), table, key),
    rowsIn: (table, partition) => readRowsIn(getState(), table, partition),
    deletedAt: (table, key) => deleteStamp(getState(), table, key),
  }) satisfies RowReadApi;

/** What validation reads of the rows an event touches, over one engine's state. */
export const stateLookup = (reads: Pick<RowReadApi, "row">, getState: () => State) =>
  ({
    row: reads.row,
    records: (table) => getState().get(table),
    partition: (table, key) => getRecord(getState(), table, key)?.partition,
  }) satisfies StateLookup;
