import type { PartitionKey, Row, RowKey, Stamp, State, TableName } from "@syncmesh/kernel";

import { getRecord, isVisible, readRow, readRowsIn } from "@syncmesh/kernel";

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
}

/** The row reads over one engine's state. */
export const createRowReads = (getState: () => State) =>
  ({
    state: getState,
    row: (table, key) => readRow(getState(), table, key),
    rowsIn: (table, partition) => readRowsIn(getState(), table, partition),
    deletedAt: (table, key) => {
      const record = getRecord(getState(), table, key);
      // a visible row is not deleted even when it carries a tombstone: an edit stamped above the
      // delete is the CRDT's answer to a concurrent pair, and `isVisible` is where that is decided
      return record === undefined || isVisible(record) ? undefined : record.deleteStamp;
    },
  }) satisfies RowReadApi;
