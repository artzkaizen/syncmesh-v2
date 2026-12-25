import type {
  DocColumns,
  Hlc,
  LineageCellRefused,
  RowKey,
  RowRecord,
  State,
  TableName,
} from "@syncmesh/kernel";

import { sha256 } from "@noble/hashes/sha2.js";
import { isVisible, parseLineageCells } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { encodeRecord } from "@syncmesh/wire";

import type { FoldBatch } from "./engine.js";
import type { Interest } from "./interest.js";
import type { StoreFailure } from "./store.js";

import { rowsIn } from "./interest.js";
import { lineageMoves } from "./lineage-moves.js";
import { rowStamps } from "./snapshot.js";

/**
 * Divergence, detected cheaply and healed by the ordinary merge (RFC-0014). A digest is a **sum**
 * mod 2^64 of each row's hash, never an XOR: XOR self-cancels, so a row present twice — the exact
 * shape a replication bug produces — would digest identical to its absence.
 *
 * The sum is order-free, which is the point: two peers that folded the same events in different
 * orders agree, and an absent table digests as an empty one, because both are the empty sum.
 */

const MOD = 1n << 64n;

/**
 * A row's contribution: the first 8 bytes of the hash of its record encoding. `encodeRecord` writes
 * cells in column order, so two peers holding the identical row agree whatever order their events
 * built its cells in. A visible row is hashed without its delete stamp: the delete lost to a later
 * write, and a peer that collected the tombstone before that write holds no such stamp.
 */
export function rowDigest(record: RowRecord): bigint {
  const { deleteStamp: _dominated, ...shown } = record;
  const hash = sha256(encodeRecord(isVisible(record) ? shown : record));
  let value = 0n;
  for (let i = 0; i < 8; i += 1) value = (value << 8n) | BigInt(hash[i] ?? 0);
  return value;
}

/**
 * Whether a digest counts the row: in the slice, and visible. A tombstone is left out: compaction
 * collects it on each peer's own schedule (gaps O1), so two peers that agree on every row they
 * show can differ on which deletes they still hold, and that is not divergence.
 */
const counted = (record: RowRecord, interest: Interest | undefined): boolean =>
  isVisible(record) && rowsIn(record, interest);

/** One table's digest, and the digest of every table, as the fingerprints a peer compares. */
export type TableDigests = ReadonlyMap<TableName, bigint>;

/**
 * Per table, the sum of its visible rows' digests — over the slice an interest names, when one is
 * given.
 * A table with no rows in that slice is absent, not zero-valued, because an absent table and an
 * empty one are the same fact.
 *
 * The scoping is what makes a comparison mean anything: two peers holding different partitions
 * would differ on every table, and the difference would say nothing about divergence.
 */
export function tableDigests(state: State, interest?: Interest): TableDigests {
  const digests = new Map<TableName, bigint>();
  for (const [table, rows] of state) {
    // summed as it walks: a table of millions is never held decoded at once
    let total: bigint | undefined;
    for (const record of rows.values())
      if (counted(record, interest)) total = ((total ?? 0n) + rowDigest(record)) % MOD;
    if (total !== undefined) digests.set(table, total);
  }
  return digests;
}

/** Every row's digest in one table, keyed — what narrows a divergent table to divergent rows. */
export function rowDigests(
  state: State,
  table: TableName,
  interest?: Interest,
): ReadonlyMap<RowKey, bigint> {
  const rows = state.get(table);
  if (rows === undefined) return new Map();
  const digests = new Map<RowKey, bigint>();
  for (const [key, record] of rows)
    if (counted(record, interest)) digests.set(key, rowDigest(record));
  return digests;
}

/** The tables whose digests differ — including one present on only one side. */
export function divergentTables(ours: TableDigests, theirs: TableDigests): readonly TableName[] {
  const names = new Set([...ours.keys(), ...theirs.keys()]);
  return [...names].filter((name) => ours.get(name) !== theirs.get(name)).sort();
}

/** The keys in one table whose digests differ — what `rowRecords` is then asked for. */
export function divergentRows(
  ours: ReadonlyMap<RowKey, bigint>,
  theirs: ReadonlyMap<RowKey, bigint>,
): readonly RowKey[] {
  const keys = new Set([...ours.keys(), ...theirs.keys()]);
  return [...keys].filter((key) => ours.get(key) !== theirs.get(key)).sort();
}

/** One row and what it is, as the two sides of a repair hand it over. */
export interface RepairRow {
  readonly key: RowKey;
  readonly record: RowRecord;
}

/**
 * What an engine offers for divergence (RFC-0014): fingerprints out, records in. Two peers that
 * folded the same events agree whatever order the events arrived in; a table only one of them
 * has shows as a difference, and an empty table is the same fact as an absent one.
 */
export interface RepairApi<Failure = LineageCellRefused | StoreFailure> {
  /**
   * A fingerprint per table — the sum of its rows' digests, over the slice an interest names.
   * Two peers must digest the same slice for a comparison to mean anything.
   */
  readonly digest: (interest?: Interest) => TableDigests;
  /** Every row's digest in one table: what narrows a divergent table to the rows that differ. */
  readonly rowDigests: (table: TableName, interest?: Interest) => ReadonlyMap<RowKey, bigint>;
  /** The records behind those keys, to hand the other side. */
  readonly rowRecords: (table: TableName, keys: readonly RowKey[]) => readonly RepairRow[];
  /**
   * Heals divergence by merging the other side's records — the ordinary field-level merge, so it
   * is commutative and safe to run in both directions. Adopts **no** cursors: a repaired row says
   * what it is, never that this peer has seen the events behind it. A record holding a lineage
   * cell of a rule this build does not run refuses the whole repair before any record joins
   * (RFC-0023 §16.1). A failed lookup of refused writes also stops the whole repair.
   */
  readonly repairRows: (
    table: TableName,
    records: readonly RepairRow[],
  ) => Promise<Result<void, Failure>>;
}

export interface RepairDeps {
  readonly getState: () => State;
  readonly mergeInto: (table: TableName, key: RowKey, record: RowRecord) => void;
  readonly persist: (batch: FoldBatch) => Promise<void>;
  readonly notify: (batch: FoldBatch) => void;
  /** The mesh's doc columns: their cells are checked before anything joins, and their moves relabelled. */
  readonly docs?: DocColumns | undefined;
  /** The engine's clock, told every stamp a record brings in ({@link rowStamps}). */
  readonly receive?: (hlc: Hlc) => void;
}

/**
 * The engine's divergence surface: fingerprints out, records in. Repair is the ordinary
 * field-level merge, which makes it commutative — both sides can run it, in either order, and
 * land on the same rows — and it adopts no cursors, because a repaired row says what it *is*,
 * never that this peer has seen the events behind it.
 */
export function createRepairPath(deps: RepairDeps): RepairApi<LineageCellRefused> {
  const { getState, mergeInto, persist, notify, docs, receive } = deps;
  return {
    digest: (interest) => tableDigests(getState(), interest),
    rowDigests: (table, interest) => rowDigests(getState(), table, interest),
    rowRecords: (table: TableName, keys: readonly RowKey[]): readonly RepairRow[] => {
      const rows = getState().get(table);
      return keys.flatMap((key) => {
        const record = rows?.get(key);
        return record === undefined ? [] : [{ key, record }];
      });
    },
    repairRows: async (table, records) => {
      if (records.length === 0) return Result.ok(undefined); // nothing to heal is not an event
      const rows = records.map(({ key, record }) => ({ table, key, record }));
      // a record holding another rule's lineage cell refuses the whole repair, before any joins
      const checked = docs === undefined ? undefined : parseLineageCells(rows, docs);
      if (checked?.isErr() === true) return Result.err(checked.error);
      const before = getState();
      if (receive !== undefined)
        for (const row of rows) for (const hlc of rowStamps(row, docs)) receive(hlc);
      for (const { key, record } of records) mergeInto(table, key, record);
      const moves = docs === undefined ? [] : lineageMoves(before, getState(), rows, docs);
      const batch: FoldBatch = {
        source: "repair",
        eventCount: records.length,
        writeTables: new Set([table]),
        writeKeys: new Map([[table, new Set(records.map((r) => r.key))]]),
        ...(moves.length > 0 && { lineageMoves: moves }),
      };
      await persist(batch);
      notify(batch);
      return Result.ok(undefined);
    },
  };
}
