import type { KeyedRecord, LineageCellRefused, State, TableName } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { createBlankIndex } from "./blank-index.js";
import type { RepairApi } from "./digest.js";
import type { SnapshotApi } from "./snapshot.js";

/** What a blanking receive offers beside the engine's own members. */
interface Blanked {
  /** `rows` without what the blanks this engine holds rule out. */
  readonly unblanked: ReturnType<typeof createBlankIndex>["api"]["unblanked"];
  /** The state with the counter totals owed to the key holder's records dropped. */
  readonly beforeHolderRows: (state: State, rows: readonly KeyedRecord[]) => State;
}

export interface ForeignRowDeps {
  readonly getState: () => State;
  readonly setState: (next: State) => void;
  readonly snapshots: SnapshotApi;
  readonly repair: RepairApi<LineageCellRefused>;
}

/** The rows of one set by table, as a repair takes them. */
const byTable = (rows: readonly KeyedRecord[]) => {
  const tables = new Map<TableName, KeyedRecord[]>();
  for (const row of rows) tables.set(row.table, [...(tables.get(row.table) ?? []), row]);
  return tables;
};

/**
 * The three ways another device's records join this engine's rows, each past the blanks this
 * engine holds (plan/api-redesign.md, 15.0 part 3): a snapshot and a repair lose what a held
 * blank rules out before they join, so a peer that has not been handed the blank cannot bring
 * the write back; the key holder's own records for rows a blank named replace what this device
 * could not rebuild.
 *
 * @returns The blanking receive's own members, and `foreign`: the three joins, which go over
 *   the engine's plain `installSnapshot` and `repairRows`.
 */
export function foreignRows<B extends Blanked>(blanking: B, deps: ForeignRowDeps) {
  const { unblanked, beforeHolderRows, ...members } = blanking;
  const { snapshots, repair } = deps;
  const repairRows: RepairApi["repairRows"] = async (table, records) => {
    const rows = await unblanked(records.map((row) => ({ table, ...row })));
    return rows.isErr() ? Result.err(rows.error) : repair.repairRows(table, rows.value);
  };
  const foreign = {
    installSnapshot: (async (snapshot) => {
      const rows = await unblanked(snapshot.rows);
      if (rows.isErr()) return Result.err(rows.error);
      return snapshots.installSnapshot({ ...snapshot, rows: rows.value });
    }) satisfies SnapshotApi["installSnapshot"],
    repairRows,
    /**
     * Joins the key holder's records for rows a blank named: the rows as they stand without the
     * write, read by the device that ruled it out. A counter total this engine could not take
     * the write back out of gives way to the key holder's.
     */
    takeBlankRows: async (
      rows: readonly KeyedRecord[],
    ): Promise<Result<void, LineageCellRefused>> => {
      deps.setState(beforeHolderRows(deps.getState(), rows));
      for (const [table, records] of byTable(rows)) {
        const repaired = await repair.repairRows(table, records);
        if (repaired.isErr()) return Result.err(repaired.error);
      }
      return Result.ok(undefined);
    },
  };
  return { ...members, foreign };
}
