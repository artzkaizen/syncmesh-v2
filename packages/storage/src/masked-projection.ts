import type { RowWrite, Withheld, WriteKeys } from "@syncmesh/engine";
import type { PartitionKey, RowKey, TableName } from "@syncmesh/kernel";

import { readPlacedRows, readWithheld } from "@syncmesh/engine";
import { isVisible, recordRow } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";
import type { Projection } from "./projection.js";

import { loadPartition, loadTables } from "./server-log.js";

const slot = (table: string, key: string): string => `${table}\u0000${key}`;

/** The rows of one commit without the ones a move beside them takes out of a partition. */
const withoutLeaving = (rows: readonly RowWrite[]): readonly RowWrite[] => {
  const moved = new Set(
    rows.flatMap(({ table, record }) =>
      table === RESERVED.placed
        ? [...readPlacedRows(recordRow(record))].flatMap(([name, keys]) =>
            [...keys].map((key) => slot(name, key)),
          )
        : [],
    ),
  );
  return moved.size === 0
    ? rows
    : rows.filter(
        ({ table, key, record }) => isVisible(record) || !moved.has(slot(String(table), key)),
      );
};

/** An act, and the partition it was said in. */
interface HeldAct extends Withheld {
  readonly partition: PartitionKey | undefined;
}

const RESERVED_TABLES: ReadonlySet<TableName> = new Set(Object.values(RESERVED));

const byTable = (rows: readonly RowWrite[]): WriteKeys => {
  const keys = new Map<TableName, Set<RowKey>>();
  for (const { table, key } of rows) keys.set(table, (keys.get(table) ?? new Set()).add(key));
  return keys;
};

/**
 * A projection that leaves out the rows the key holder put out of use
 * (plan/api-redesign.md, 15.5 and 15.14): the store keeps what it knows of them, and no table the
 * app reads has them. An act that arrives takes its rows out in its own commit, and one that is
 * taken back puts them in again, because the engine names those rows as moved beside it.
 *
 * With `keepsMoved`, for a store that holds every partition, a row that leaves one stays in the
 * app's table until it arrives in the other: deleting it there would take what other tables hang on it.
 */
export function maskedProjection(
  projection: Projection,
  driver: SqlDriver,
  { keepsMoved = false }: { readonly keepsMoved?: boolean } = {},
): Projection {
  const acts = new Map<string, HeldAct>();
  let hidden = new Set<string>();
  /** The partitions that are out of use whole, whatever rows of theirs an act could name. */
  let gone = new Set<string>();
  let reading: Promise<void> | undefined;
  const settle = (): void => {
    gone = new Set(
      [...acts.values()].flatMap(({ whole, ended, partition }) =>
        whole && !ended && partition !== undefined ? [partition] : [],
      ),
    );
    hidden = new Set(
      [...acts.values()].flatMap(({ ended, rows }) =>
        ended ? [] : [...rows].flatMap(([table, keys]) => [...keys].map((key) => slot(table, key))),
      ),
    );
  };
  /** Takes in the acts among some rows; answers whether there were any. */
  const learn = (rows: readonly RowWrite[]): readonly HeldAct[] => {
    const learned = rows.flatMap(({ table, key, record }): readonly HeldAct[] => {
      const act = table === RESERVED.withheld ? readWithheld(recordRow(record)) : undefined;
      if (act === undefined) return [];
      const held = { ...act, partition: record.partition };
      acts.set(key, held);
      return [held];
    });
    if (learned.length > 0) settle();
    return learned;
  };
  /** Every act the store holds, read once, before the first rows are written. */
  const ready = () =>
    (reading ??= loadTables(driver, [RESERVED.withheld]).then(
      // a failure is the commit's: rows that may be hidden are not written as if they were not
      (rows) => void learn(rows.unwrap()),
    ));
  const isHidden = ({ table, key, record }: RowWrite): boolean =>
    hidden.has(slot(table, key)) || (record.partition !== undefined && gone.has(record.partition));
  /** Takes a whole partition's rows out of the app's tables, or puts them back. */
  const turn = async ({ ended, partition }: HeldAct): Promise<void> => {
    if (partition === undefined) return;
    const rows = (await loadPartition(driver, partition)).unwrap();
    const own = rows.filter(({ table }) => !RESERVED_TABLES.has(table));
    if (ended) await projection.apply(own.filter((row) => !isHidden(row)));
    else await projection.remove(byTable(own));
  };
  return {
    ...projection,
    apply: async (written) => {
      await ready();
      const rows = keepsMoved ? withoutLeaving(written) : written;
      const learned = learn(rows);
      // an act over a partition its maker does not read names no row of it
      for (const act of learned) if (act.whole && act.rows.size === 0) await turn(act);
      if (hidden.size === 0 && gone.size === 0) return projection.apply(rows);
      await projection.apply(
        rows.map((row) =>
          // a record with no cells is no row yet, which is what an app's table has of a hidden one
          isHidden(row) ? { ...row, record: { cells: new Map() } } : row,
        ),
      );
      // rows an act names that are not among these: written by a commit before this one
      const named = new Set(rows.map(({ table, key }) => slot(table, key)));
      for (const { ended, rows: keys } of learned)
        if (
          !ended &&
          [...keys].some(([table, set]) => [...set].some((key) => !named.has(slot(table, key))))
        )
          await projection.remove(keys);
    },
    clear: async () => {
      acts.clear();
      settle();
      // the log is about to be folded again from nothing, and the acts with it
      reading = Promise.resolve();
      await projection.clear();
    },
  };
}
