import type {
  CellValue,
  Change,
  ColumnName,
  PartitionKey,
  Procedure,
  Row,
  RowKey,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";
import type { ShownRows } from "@syncmesh/storage";

import { isVisible, recordRow } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";
import { loadRows, loadTables } from "@syncmesh/storage";

import type { DeviceMemory } from "../install-memory.js";
import type { RowGateDeps } from "./gate.js";
import type { GatedTable } from "./rule.js";

import { asError } from "../errors.js";
import { BESIDE, SAID_AGAIN, SHOW } from "./said-again.js";

/** Where the server's log has been read up to, and which tables were handed out once whole. */
export const PLACE = "~shown";

const OWN: ReadonlySet<TableName> = new Set(Object.values(RESERVED));

/**
 * Rows that were handed out as something their rule read otherwise, as they are now. An event that
 * says what one was is no longer anybody's who may not have it as it is.
 */
export interface Superseded {
  readonly get: (table: string, key: string) => Row | undefined;
  readonly has: (table: string, key: string) => boolean;
  readonly set: (table: string, key: string, row: Row) => void;
}

export const createSuperseded = (): Superseded => {
  const rows = new Map<string, Row>();
  const slot = (table: string, key: string): string => `${table}\u0000${key}`;
  return {
    get: (table, key) => rows.get(slot(table, key)),
    has: (table, key) => rows.has(slot(table, key)),
    set: (table, key, row) => void rows.set(slot(table, key), row),
  };
};

const differs = (a: Row, b: Row): boolean =>
  JSON.stringify([...a].sort()) !== JSON.stringify([...b].sort());

/** Says again, row by row, what the server's writes did to the tables whose rows it hands out. */
export function createHandOut(
  deps: Pick<RowGateDeps, "mesh" | "driver" | "serve"> & {
    readonly tables: ReadonlyMap<string, GatedTable>;
    readonly shown: ShownRows;
    readonly superseded: Superseded;
    readonly memory: DeviceMemory;
    /** Takes a row from the devices that might have it as it was and may not as it is. */
    readonly takeAway: (
      gated: GatedTable,
      partition: PartitionKey,
      was: Row,
      now: Row,
    ) => Promise<void>;
  },
) {
  const { mesh, driver, tables, shown, superseded, memory, takeAway } = deps;
  const { engine } = mesh;
  const self = engine.peerId;

  const write = async (
    procedure: Procedure,
    partition: PartitionKey,
    changes: readonly Change[],
  ): Promise<void> => {
    await deps.serve(partition);
    const written = await engine.mutate(
      procedure,
      (tx) => {
        for (const change of changes)
          if (change.kind === "insert") tx.insert(change.table, change.key, change.row);
          else if (change.kind === "update") tx.update(change.table, change.key, change.patch);
          else if (change.kind === "delete") tx.delete(change.table, change.key);
      },
      { server: true, partition },
    );
    if (written.isErr()) throw asError(written.error);
  };

  const read = async (table: TableName, key: RowKey) =>
    (await loadRows(driver, new Map([[table, new Set([key])]]))).unwrap()[0]?.record;

  /** Hands out one row as it stands now, and takes it from whoever may not have it any more. */
  const show = async (gated: GatedTable, partition: PartitionKey, key: RowKey): Promise<void> => {
    const { name } = gated.table;
    const record = await read(name, key);
    if (record === undefined || !isVisible(record)) return shown.drop(name, key);
    const row = recordRow(record);
    const was = await shown.get(name, key);
    const before = was && recordRow(was);
    const cells = new Map([...record.cells].filter(([column]) => gated.columns.has(column)));
    const moved = before !== undefined && differs(before, recordRow({ ...record, cells }));
    const ever = moved || superseded.has(name, key);
    // before it is said: the rooms judge the event that says it as it is stored
    if (ever) superseded.set(name, key, row);
    await write(SHOW, partition, [{ kind: "insert", table: name, key, row }]);
    await shown.put(name, key, { ...record, cells }, ever);
    if (moved) await takeAway(gated, partition, before, row);
  };

  /** Says again what a write said of tables every member has: their devices are not sent the write. */
  const beside = async (partition: PartitionKey, changes: readonly Change[]): Promise<void> => {
    const again: Change[] = [];
    for (const change of changes) {
      if (change.kind === "doc" || change.kind === "unknown") continue;
      const record = await read(change.table, change.key);
      if (change.kind === "delete" || record === undefined) again.push(change);
      else if (change.kind === "insert") again.push({ ...change, row: recordRow(record) });
      else {
        // as it stands now: a later write of somebody's is not to be put back
        const cells = [...change.patch.keys()].map((column): readonly [ColumnName, CellValue] => [
          column,
          record.cells.get(column)?.value ?? null,
        ]);
        again.push({ ...change, patch: new Map(cells) });
      }
    }
    if (again.length > 0) await write(BESIDE, partition, again);
  };

  const handOut = async (event: SyncEvent): Promise<void> => {
    const { partition, changes, procedure } = event;
    if (event.peerId !== self || partition === undefined) return;
    if (SAID_AGAIN.has(procedure)) return;
    const touched = changes.filter(({ table }) => tables.has(table));
    if (touched.length === 0) return;
    const others = changes.filter(({ table }) => !tables.has(table) && !OWN.has(table));
    // one that only deletes goes out as it is
    if (touched.every(({ kind }) => kind === "delete")) {
      for (const { table, key } of touched) await shown.drop(table, key);
      return;
    }
    if (others.length > 0) await beside(partition, others);
    for (const { table, key } of touched) {
      const gated = tables.get(table);
      if (gated !== undefined) await show(gated, partition, key);
    }
  };

  /** Hands out every row of a table that had none handed out: one whose visibility was just declared. */
  const first = async (gated: GatedTable): Promise<void> => {
    const mark = `${PLACE}.${gated.table.name}`;
    if ((await memory.read(mark)).unwrap() !== undefined) return;
    for (const { key, record } of (await loadTables(driver, [gated.table.name])).unwrap())
      if (record.partition !== undefined) await show(gated, record.partition, key);
    (await memory.keep(mark, "yes")).unwrap();
  };

  return { handOut, first };
}
