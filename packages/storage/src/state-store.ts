import type { Coverage, RowWrite, StateStore } from "@syncmesh/engine";
import type { RowKey, State, TableName, TableState } from "@syncmesh/kernel";

import { StateCorrupt, packedTable, type StoreFailure } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { packRecord, unpackRecord } from "@syncmesh/wire";

import type { SqlDriver, SqlRow, SqlValue } from "./driver.js";
import type { Projection } from "./projection.js";

import { driverDialect } from "./dialect.js";
import { insertRows } from "./many-rows.js";
import { serverLogSql } from "./server-log-sql.js";
import { loadRows, loadTables, placedRow } from "./server-log.js";
import {
  CURSOR_FLOOR,
  CURSOR_HELD,
  attempt,
  parseCoverage,
  inTransaction,
  rowScope,
} from "./sql.js";

const corrupt = (message: string) => new StateCorrupt({ message });

const LOAD_PAGE = 50_000;

/**
 * Where a stored row belongs and the bytes it holds, without reading inside them.
 *
 * The blob check stays eager because it is free and catches the shape of damage a migration or a
 * hand-edited database produces; what the bytes *contain* is checked when they are decoded, which
 * is now the first time the row is wanted rather than the moment the database opens.
 */
function parseStateRow(
  row: SqlRow,
): Result<readonly [TableName, RowKey, Uint8Array], StateCorrupt> {
  const [table, key, record] = row;
  if (!(record instanceof Uint8Array)) return Result.err(corrupt("record is not a blob"));
  // SAFETY: these columns were written from a TableName and a RowKey by commit()
  return Result.ok([String(table) as TableName, String(key) as RowKey, record] as const);
}

/**
 * One row of a table, decoded on the spot, so a cache the build can no longer read is found here.
 *
 * The rest of the cache is decoded when it is read (`packedTable`), which on its own would move the
 * discovery of a damaged cache to whenever a row was first touched — and the engine's answer to a
 * damaged cache is to clear it and rebuild from the log, which it can only do while it is still
 * opening. The realistic damage is not one rotted row but a *format* the running build no longer
 * reads, after an upgrade or a schema change, and that shows in the first row as surely as in all
 * of them. So one per table is decoded and thrown away: enough to keep the rebuild reachable, at a
 * cost that does not grow with the data. A single damaged row among sound ones is still found, but
 * when it is read rather than when the database opens.
 */
function firstDecodes(records: ReadonlyMap<RowKey, Uint8Array>): Result<void, StateCorrupt> {
  for (const record of records.values())
    return unpackRecord(record)
      .mapError((e) => corrupt(e.message))
      .map(() => undefined);
  return Result.ok(undefined);
}

/**
 * Each row once, the last write of a key kept: one multi-row upsert may not meet a key twice on
 * Postgres, and the last write is what a statement per row would have left.
 */
const onePerKey = (rows: readonly RowWrite[]): readonly RowWrite[] => {
  const kept = new Map<string, RowWrite>();
  for (const row of rows) kept.set(`${row.table}\u0000${row.key}`, row);
  return kept.size === rows.length ? rows : [...kept.values()];
};

export interface SqlStateStoreOptions {
  /** Also writes each committed row into the app's own tables (D20); `tablesProjection` builds one. */
  readonly projection?: Projection;
  /** The caller holds the transaction; see `SqlEventStoreOptions.nested`. */
  readonly nested?: boolean;
  /** Cached rows per read when the state loads. Default 50,000. */
  readonly loadPage?: number;
  /**
   * Keeps the rows in the one-copy layout (`installServerLog`): each is written with its
   * partition, the store answers `load` by key, and a commit writes only the cursors that moved
   * since this store last wrote them. What a server's state is opened with.
   */
  readonly placed?: boolean;
  /**
   * What the cursor table was last written with, for two `placed` stores over one connection to
   * share: the one a transaction writes through and the one outside it.
   */
  readonly written?: WrittenCursors;
}

/** What one process last wrote to the cursor table; see {@link SqlStateStoreOptions.written}. */
export interface WrittenCursors {
  readonly cursors: Map<string, number>;
  /** The held run as it was last written, so an unchanged one is not written again. */
  held?: string | undefined;
  scope?: string | null | undefined;
}

export const createWrittenCursors = (): WrittenCursors => ({ cursors: new Map() });

/**
 * The cursors of a coverage as `(peer, kind, seq)` rows, less the ones `written` already holds;
 * `written` is brought up to date. One process writes a server's state, so what it last wrote is
 * what the table holds, until a transaction fails: {@link SqlStateStore.forgetWritten}.
 */
const movedCursors = (
  coverage: Coverage,
  written: Map<string, number> | undefined,
): (readonly [string, number, number])[] => {
  const all: (readonly [string, number, number])[] = [
    ...[...coverage.synced].map(([peer, seq]) => [peer, 0, seq] as const),
    ...[...coverage.local].map(([peer, seq]) => [peer, 1, seq] as const),
    ...[...(coverage.floor ?? [])].map(([peer, seq]) => [peer, CURSOR_FLOOR, seq] as const),
  ];
  if (written === undefined) return all;
  return all.filter(([peer, kind, seq]) => {
    const slot = `${kind}:${peer}`;
    if (written.get(slot) === seq) return false;
    written.set(slot, seq);
    return true;
  });
};

/** A SQL state store, with what a store in the one-copy layout adds. */
export interface SqlStateStore extends StateStore {
  /**
   * Forgets which cursors this store has written, so the next commit writes them all: what a
   * transaction that did not commit calls for. Present on a `placed` store.
   */
  readonly forgetWritten?: () => void;
}

/**
 * Opens the persisted state in the database behind `driver`; shares it with `sqlEventStore`.
 * Records with their stamps live in the sidecar; with a projection, the values also land in the
 * app's tables in the same transaction.
 *
 * @example
 * const driver = bunSqlDriver("app.db");
 * const stateStore = (await sqlStateStore(driver)).unwrap();
 */
export function sqlStateStore(
  driver: SqlDriver,
  options: SqlStateStoreOptions = {},
): Promise<Result<SqlStateStore, StoreFailure>> {
  const { projection, loadPage = LOAD_PAGE } = options;
  const { state: SQL, migrate } = driverDialect(driver);
  const placed = options.placed === true ? serverLogSql(driver) : undefined;
  const written = placed === undefined ? undefined : (options.written ?? createWrittenCursors());
  const transaction = <T>(fn: () => Promise<T>): Promise<T> =>
    options.nested === true ? fn() : inTransaction(driver, fn);
  const query = (message: string, sql: string, values: readonly SqlValue[] = []) =>
    attempt(message, () => driver.all(sql, values));

  const store: SqlStateStore = {
    ...(placed !== undefined && {
      load: (keys) => loadRows(driver, keys),
      loadTables: (tables) => loadTables(driver, tables),
      forgetWritten: () => {
        if (written === undefined) return;
        written.cursors.clear();
        written.held = undefined;
        written.scope = undefined;
      },
    }),
    isEmpty: () =>
      query("isEmpty failed", SQL.anyCursor).then((r) => r.map((rows) => rows.length === 0)),
    loadAll: () =>
      Result.gen(async function* () {
        const stored = new Map<TableName, Map<RowKey, Uint8Array>>();
        let after: readonly [string, string] = ["", ""];
        for (;;) {
          const rows = yield* Result.await(
            query("loadAll failed", SQL.selectRowsAfter, [...after, loadPage]),
          );
          for (const row of rows) {
            const [table, key, record] = yield* parseStateRow(row);
            const records = stored.get(table) ?? new Map<RowKey, Uint8Array>();
            records.set(key, record);
            stored.set(table, records);
            after = [table, key];
          }
          if (rows.length < loadPage) break;
        }
        // the blobs go in undecoded, and each is decoded when the engine first reads its row
        const state = new Map<TableName, TableState>();
        for (const [table, records] of stored) {
          yield* firstDecodes(records);
          state.set(table, packedTable(records));
        }
        return Result.ok<State>(state);
      }),
    loadCursors: () =>
      Result.gen(async function* () {
        const rows = yield* Result.await(query("loadCursors failed", SQL.selectCursors));
        const coverage = yield* parseCoverage(rows);
        const scoped = yield* Result.await(query("loadScope failed", SQL.selectScope));
        const scope = rowScope(scoped);
        // the numbers and the interest that makes them true load together or the cursor is a lie
        return Result.ok<Coverage>(scope === undefined ? coverage : { ...coverage, scope });
      }),
    commit: (rows, coverage) =>
      attempt("commit failed", () =>
        transaction(async () => {
          if (placed === undefined)
            await insertRows(
              driver,
              SQL.upsertRow,
              onePerKey(rows).map(({ table, key, record }) => [table, key, packRecord(record)]),
            );
          else
            await insertRows(
              driver,
              placed.upsertRow,
              onePerKey(rows).map((row) => placedRow(row, packRecord)),
            );
          await insertRows(driver, SQL.upsertCursor, movedCursors(coverage, written?.cursors));
          // replaced whole: a held run lowered by a torn log, or dropped with the scope, must not
          // load back as one still held
          const held = [...(coverage.held ?? [])];
          const heldNow = JSON.stringify(held);
          if (written === undefined || heldNow !== written.held) {
            await driver.run(`${SQL.clearCursors} WHERE local = ${CURSOR_HELD}`);
            for (const [peer, seq] of held)
              await driver.run(SQL.upsertCursor, [peer, CURSOR_HELD, seq]);
            if (written !== undefined) written.held = heldNow;
          }
          // in the same transaction as the numbers: a scope that survived a commit the cursors
          // did not, or the other way round, is exactly the mismatch D23 exists to prevent
          const scope = coverage.scope ?? null;
          if (written === undefined || scope !== written.scope) {
            if (scope === null) await driver.run(SQL.clearScope);
            else await driver.run(SQL.upsertScope, [scope]);
            if (written !== undefined) written.scope = scope;
          }
          await projection?.apply(onePerKey(rows));
        }),
      ),
    remove: (keys) =>
      attempt("remove failed", () =>
        transaction(async () => {
          for (const [table, set] of keys)
            for (const key of set) await driver.run(SQL.deleteRow, [table, key]);
          await projection?.remove(keys);
        }),
      ),
    ...(projection !== undefined && {
      derive: (rows) => attempt("derive failed", () => transaction(() => projection.derive(rows))),
      writeDocColumns: (writes) =>
        attempt("document column write failed", () =>
          transaction(() => projection.writeDocColumns(writes)),
        ),
    }),
    clear: () =>
      attempt("clear failed", () =>
        transaction(async () => {
          await driver.run(SQL.clearRows);
          await driver.run(SQL.clearCursors);
          await driver.run(SQL.clearScope);
          await projection?.clear();
        }),
      ),
  };

  if (options.nested === true) return Promise.resolve(Result.ok(store)); // the owner migrated
  return attempt("open failed", async () => {
    await migrate(driver);
    await projection?.prepare?.();
  }).then((opened) => opened.map(() => store));
}

/** `sqlStateStore` under its SQLite-era name; the store speaks whatever dialect the driver has. */
export const sqliteStateStore = sqlStateStore;
export type SqliteStateStoreOptions = SqlStateStoreOptions;
