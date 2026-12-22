import type { KeyedRecord, MergeSpec, State, TableName, TableState } from "@syncmesh/kernel";

import { isCounterRecord, keyedRecords } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import { StoreFailure } from "./store.js";

/** An aggregate cannot say which increments a blank removes, or which overlap local writes. */
export function checkCounterRows(rows: Iterable<KeyedRecord>, merge: MergeSpec | undefined) {
  if (merge !== undefined)
    for (const { table, key, record } of rows) {
      const rules = merge.get(table);
      if (rules === undefined) continue;
      for (const [column, rule] of rules) {
        if (rule !== "counter") continue;
        const cell = record.cells.get(column);
        if (cell !== undefined && !isCounterRecord(cell.value))
          return Result.err(
            new StoreFailure({
              message: `${table}/${key}.${column} lacks individual counter changes. Rebuild from the complete log or rejoin from an upgraded peer.`,
            }),
          );
      }
    }
  return Result.ok(undefined);
}

/** Leave lazy tables without counters undecoded during boot. */
export function checkCounterState(state: State, merge: MergeSpec | undefined) {
  const tables = new Map<TableName, TableState>();
  for (const [table, rules] of merge ?? []) {
    if (![...rules.values()].includes("counter")) continue;
    const records = state.get(table);
    if (records !== undefined) tables.set(table, records);
  }
  return checkCounterRows(keyedRecords(tables), merge);
}
