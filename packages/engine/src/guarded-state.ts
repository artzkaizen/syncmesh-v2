import type { RowKey, RowRecord, State, TableName, TableState } from "@syncmesh/kernel";

import { getRecord } from "@syncmesh/kernel";

/**
 * A row was read that this engine does not hold in memory. An engine that loads rows on demand
 * (`EngineOptions.rows`) holds only the rows of the work in progress; a read of any other is
 * answered with this, never with "absent". {@link OnDemandRows.read} loads the row and runs the
 * read again.
 */
export class RowNotHeld extends Error {
  constructor(
    readonly table: TableName,
    readonly key: RowKey,
  ) {
    super(
      `the row ${String(table)}/${String(key)} is not in memory: this engine loads rows on demand, so read it through engine.read()`,
    );
    this.name = "RowNotHeld";
  }
}

/**
 * A whole table was walked on an engine that holds only the rows of the work in progress
 * (`EngineOptions.rows`). There is no honest answer: the rows it would leave out are in the
 * database.
 */
export class TableNotHeld extends Error {
  constructor(readonly table: TableName | undefined) {
    super(
      `${table === undefined ? "the state" : `the table ${String(table)}`} cannot be walked: this engine loads rows on demand and holds only the rows of the work in progress`,
    );
    this.name = "TableNotHeld";
  }
}

/** One table as a reader sees it: a row that is not held is said, and the table cannot be walked. */
const guardedTable = (
  table: TableName,
  isHeld: (table: TableName, key: RowKey) => boolean,
  getState: () => State,
): TableState => {
  const walk = (): never => {
    throw new TableNotHeld(table);
  };
  const get = (key: RowKey): RowRecord | undefined => {
    if (!isHeld(table, key)) throw new RowNotHeld(table, key);
    return getRecord(getState(), table, key);
  };
  return {
    get,
    has: (key) => get(key) !== undefined,
    get size(): number {
      return walk();
    },
    forEach: walk,
    entries: walk,
    keys: walk,
    values: walk,
    [Symbol.iterator]: walk,
  };
};

/** The state as a reader sees it: every table guarded, and the tables themselves not walkable. */
export const guardedState = (
  isHeld: (table: TableName, key: RowKey) => boolean,
  getState: () => State,
  /** Tables held whole: handed over as they are, since every row of one is in memory. */
  resident: ReadonlySet<TableName>,
): State => {
  const walk = (): never => {
    throw new TableNotHeld(undefined);
  };
  return {
    get: (table) =>
      resident.has(table) ? getState().get(table) : guardedTable(table, isHeld, getState),
    has: () => true,
    get size(): number {
      return walk();
    },
    forEach: walk,
    entries: walk,
    keys: walk,
    values: walk,
    [Symbol.iterator]: walk,
  };
};
