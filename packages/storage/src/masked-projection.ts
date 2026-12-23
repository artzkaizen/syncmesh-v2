import type { RowWrite, Withheld } from "@syncmesh/engine";

import { readWithheld } from "@syncmesh/engine";
import { recordRow } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";
import type { Projection } from "./projection.js";

import { loadTables } from "./server-log.js";

const slot = (table: string, key: string): string => `${table}\u0000${key}`;

/**
 * A projection that leaves out the rows the key holder put out of use
 * (plan/api-redesign.md, 15.5 and 15.14): the store keeps what it knows of them, and no table the
 * app reads has them. An act that arrives takes its rows out in its own commit, and one that is
 * taken back puts them in again, because the engine names those rows as moved beside it.
 */
export function maskedProjection(projection: Projection, driver: SqlDriver): Projection {
  const acts = new Map<string, Withheld>();
  let hidden = new Set<string>();
  let reading: Promise<void> | undefined;
  const settle = (): void => {
    hidden = new Set(
      [...acts.values()].flatMap(({ ended, rows }) =>
        ended ? [] : [...rows].flatMap(([table, keys]) => [...keys].map((key) => slot(table, key))),
      ),
    );
  };
  /** Takes in the acts among some rows; answers whether there were any. */
  const learn = (rows: readonly RowWrite[]): readonly Withheld[] => {
    const learned = rows.flatMap(({ table, key, record }) => {
      const act = table === RESERVED.withheld ? readWithheld(recordRow(record)) : undefined;
      if (act !== undefined) acts.set(key, act);
      return act ?? [];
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
  return {
    ...projection,
    apply: async (rows) => {
      await ready();
      const learned = learn(rows);
      if (hidden.size === 0) return projection.apply(rows);
      await projection.apply(
        rows.map((row) =>
          // a record with no cells is no row yet, which is what an app's table has of a hidden one
          hidden.has(slot(row.table, row.key)) ? { ...row, record: { cells: new Map() } } : row,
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
