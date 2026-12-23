import type { MergeSpec, RowKey, RowRecord, State, SyncEvent, TableName } from "@syncmesh/kernel";

import { getRecord } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";

import type { RowWrite, StateStore, WriteKeys } from "./state-store.js";

import { revocationKey } from "./authority.js";
import { checkCounterRows } from "./counter-rows.js";
import { RowNotHeld, guardedState } from "./guarded-state.js";
import { StoreFailure, orThrow } from "./store.js";
import { withheldBy } from "./withheld.js";

/**
 * Every row judging and folding these events reads: the row each change writes, and for an event
 * in a partition the two reserved rows the ladder reads by key: that partition's rules and its
 * author's revocation there. What an engine that loads rows on demand reads before a batch, in
 * one query; a row a rule reads beyond these is loaded when the rule first asks for it.
 */
export function readKeys(
  events: readonly Pick<SyncEvent, "peerId" | "partition" | "changes">[],
): WriteKeys {
  const keys = new Map<TableName, Set<RowKey>>();
  const add = (table: TableName, key: RowKey) =>
    void keys.set(table, (keys.get(table) ?? new Set()).add(key));
  for (const event of events) {
    for (const change of event.changes) {
      add(change.table, change.key);
      for (const [table, hidden] of withheldBy(change)) for (const key of hidden) add(table, key);
    }
    if (event.partition === undefined) continue;
    // SAFETY: the `_policy` row of an instance is keyed by that instance's own key
    add(RESERVED.policy, String(event.partition) as RowKey);
    add(RESERVED.revocations, revocationKey(event.partition, event.peerId));
  }
  return keys;
}

export { RowNotHeld, TableNotHeld } from "./guarded-state.js";

/** Where an engine that loads rows on demand reads them from: a state store that can answer by key. */
export type RowSource = Pick<StateStore, "load">;

type Load = NonNullable<StateStore["load"]>;

export interface OnDemandDeps {
  /** The state the fold writes: the rows held, and nothing else. */
  readonly getState: () => State;
  readonly setState: (next: State) => void;
  /** The state store rows are read from when no transaction's own is given. */
  readonly source: RowSource;
  readonly merge?: MergeSpec | undefined;
  /** Tables held whole and never let go: every key of one is held, and it can be walked. */
  readonly resident?: ReadonlySet<TableName>;
}

/** How rows are taken into memory for one piece of work. */
export interface HoldOptions {
  /** The store to read through: a transaction's own, so the read sees what it has written. */
  readonly from?: RowSource | undefined;
  /**
   * Reads every row again, held or not, and replaces what memory has: what a write does inside
   * its transaction, where the database is the truth and no other write is in flight.
   */
  readonly fresh?: boolean;
}

/** The rows an engine holds in memory while it loads the rest on demand. */
export interface OnDemandRows {
  /** The state as every reader but the fold sees it: a row not held throws {@link RowNotHeld}. */
  readonly view: () => State;
  /**
   * Loads these rows in one read and keeps them in memory until the release it answers with is
   * called. A row nobody holds any longer leaves memory.
   *
   * @throws {StoreFailure} When the rows cannot be read.
   */
  readonly hold: (keys: WriteKeys, options?: HoldOptions) => Promise<() => void>;
  /**
   * Runs `fn`, loading each row it reads that is not held and running it again, and keeps what it
   * loaded until `fn` settles. `fn` runs more than once, so it only reads.
   */
  readonly read: <T>(fn: () => T | Promise<T>, options?: HoldOptions) => Promise<T>;
  /** Puts these rows back as they were, for a fold whose transaction did not commit. */
  readonly restore: (
    rows: ReadonlyMap<TableName, ReadonlyMap<RowKey, RowRecord | undefined>>,
  ) => void;
  /** The records held for `keys` now; a key with no record maps to `undefined`. */
  readonly records: (keys: WriteKeys) => Map<TableName, Map<RowKey, RowRecord | undefined>>;
  /** How many reads met a row that was not held and had to load it. */
  readonly misses: () => number;
  /** How many rows are held now. */
  readonly held: () => number;
}

/**
 * The {@link RowNotHeld} behind a throw, if there is one: a read made inside a `Result` callback
 * surfaces as a panic that carries it as its cause.
 */
export const rowNotHeld = (thrown: Error): RowNotHeld | undefined => {
  let cause: unknown = thrown;
  for (let depth = 0; depth < 8 && cause instanceof Error; depth += 1) {
    if (cause instanceof RowNotHeld) return cause;
    cause = cause.cause;
  }
  return undefined;
};

type Placed = readonly [TableName, RowKey, RowRecord | undefined];

const oneKey = (table: TableName, key: RowKey): WriteKeys => new Map([[table, new Set([key])]]);

/** The rows `load` is asked for: every key with `fresh`, otherwise the ones nobody holds. */
const wanted = (
  keys: WriteKeys,
  pins: ReadonlyMap<TableName, ReadonlyMap<RowKey, number>>,
  fresh: boolean,
): WriteKeys => {
  if (fresh) return keys;
  const missing = new Map<TableName, Set<RowKey>>();
  for (const [table, set] of keys)
    for (const key of set)
      if (pins.get(table)?.has(key) !== true)
        missing.set(table, (missing.get(table) ?? new Set()).add(key));
  return missing;
};

const count = (keys: WriteKeys): number => {
  let total = 0;
  for (const set of keys.values()) total += set.size;
  return total;
};

export function createOnDemandRows(deps: OnDemandDeps): OnDemandRows {
  const { getState, setState, source } = deps;
  /** How many pieces of work hold each row; a row with no entry is not in memory. */
  const pins = new Map<TableName, Map<RowKey, number>>();
  let missed = 0;
  let size = 0;

  const resident = deps.resident ?? new Set<TableName>();
  const isHeld = (table: TableName, key: RowKey): boolean =>
    resident.has(table) || pins.get(table)?.has(key) === true;
  /** `keys` without the tables held whole: those are never loaded again and never let go. */
  const loadable = (keys: WriteKeys): WriteKeys =>
    resident.size === 0 ? keys : new Map([...keys].filter(([table]) => !resident.has(table)));

  /** Sets or drops records in memory, one copy of each table touched. */
  const place = (placed: readonly Placed[]): void => {
    if (placed.length === 0) return;
    const state = getState();
    const next = new Map(state);
    const copied = new Map<TableName, Map<RowKey, RowRecord>>();
    for (const [table, key, record] of placed) {
      const rows = copied.get(table) ?? new Map(state.get(table));
      copied.set(table, rows);
      if (record === undefined) rows.delete(key);
      else rows.set(key, record);
    }
    for (const [table, rows] of copied) next.set(table, rows);
    setState(next);
  };

  const pin = (keys: WriteKeys): void => {
    for (const [table, set] of keys) {
      const held = pins.get(table) ?? new Map<RowKey, number>();
      pins.set(table, held);
      for (const key of set) {
        const before = held.get(key);
        if (before === undefined) size += 1;
        held.set(key, (before ?? 0) + 1);
      }
    }
  };

  const unpin = (keys: WriteKeys): void => {
    const gone: Placed[] = [];
    for (const [table, set] of keys) {
      const held = pins.get(table);
      if (held === undefined) continue;
      for (const key of set) {
        const left = (held.get(key) ?? 0) - 1;
        if (left > 0) {
          held.set(key, left);
          continue;
        }
        if (held.delete(key)) size -= 1;
        gone.push([table, key, undefined]);
      }
      if (held.size === 0) pins.delete(table);
    }
    place(gone);
  };

  /** What a load answered, put into memory: a row somebody took hold of meanwhile is left as it is. */
  const seat = (asked: WriteKeys, rows: readonly RowWrite[], fresh: boolean): void => {
    const found = new Map(rows.map((row) => [`${row.table}\u0000${row.key}`, row.record]));
    const placed: Placed[] = [];
    for (const [table, set] of asked)
      for (const key of set)
        if (fresh || !isHeld(table, key))
          placed.push([table, key, found.get(`${table}\u0000${key}`)]);
    place(placed);
  };

  const hold: OnDemandRows["hold"] = async (named, options = {}) => {
    const keys = loadable(named);
    const fresh = options.fresh === true;
    const asked = wanted(keys, pins, fresh);
    if (count(asked) > 0) {
      // SAFETY: an engine is given `rows: "on-demand"` only over a state store that can `load`
      const load = (options.from?.load ?? source.load) as Load;
      const rows = orThrow(await widened(load(asked)));
      orThrow(checkCounterRows(rows, deps.merge));
      seat(asked, rows, fresh);
    }
    pin(keys);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unpin(keys);
    };
  };

  const view = (): State => guardedState(isHeld, getState, resident);

  return {
    view,
    hold,
    read: async (fn, options = {}) => {
      const releases: (() => void)[] = [];
      try {
        for (;;) {
          try {
            return await fn();
          } catch (cause) {
            const miss = cause instanceof Error ? rowNotHeld(cause) : undefined;
            if (miss === undefined) throw cause;
            missed += 1;
            releases.push(await hold(oneKey(miss.table, miss.key), { from: options.from }));
          }
        }
      } finally {
        for (const release of releases) release();
      }
    },
    restore: (rows) => {
      const placed: Placed[] = [];
      for (const [table, records] of rows)
        for (const [key, record] of records)
          if (isHeld(table, key)) placed.push([table, key, record]);
      place(placed);
    },
    records: (keys) => {
      const state = getState();
      const out = new Map<TableName, Map<RowKey, RowRecord | undefined>>();
      for (const [table, set] of keys) {
        const records = new Map<RowKey, RowRecord | undefined>();
        for (const key of set) records.set(key, getRecord(state, table, key));
        out.set(table, records);
      }
      return out;
    },
    misses: () => missed,
    held: () => size,
  };
}

/** A load's answer, a damaged row read as the store failing: there is no log to rebuild it from here. */
const widened = async (loading: ReturnType<Load>) =>
  (await loading).mapError((error) =>
    error._tag === "StateCorrupt"
      ? new StoreFailure({ message: error.message, cause: error })
      : error,
  );
