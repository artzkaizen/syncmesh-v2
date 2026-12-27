import type { Mesh } from "@syncmesh/client";
import type { Result as ResultType } from "@syncmesh/result";
import type { LogPlacement, SqlDialect } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { ATTACHED_LOG, logTable, stateTable } from "@syncmesh/storage";

import type { DevtoolsStore, SqlRow } from "../contract.js";

import { QueryFailed } from "../contract.js";

/**
 * What the database can be asked about itself, without ever being asked what it holds.
 *
 * Every statement here counts, groups or measures. None of them selects `core`, and the one that
 * comes near it selects `length(core)` — those are the exact bytes an author signed, and a devtool
 * is owed the weight of the log and not a word of its contents. The same line separates this from
 * the app's own tables: a row count is a fact about storage, a row is somebody's data.
 *
 * Three spellings of one namespace: `syncmesh_events` where SQLite has one file, `syncmesh.events`
 * beside `syncmesh_state_rows` where the log is a second file, and `syncmesh.` before both in the
 * schema Postgres gets (RFC-0022). Nothing on `Mesh` says which one is underneath (`query` is the
 * driver's `all` and nothing else), so this asks each in turn. The answer is remembered.
 */

interface StoreSql {
  /** Answers only on the database these statements are written for. */
  readonly probe: string;
  readonly log: string;
  readonly tables: string;
  readonly floors: string;
  readonly writes: string;
  readonly version: string;
}

const statements = (
  log: LogPlacement,
  dialect: SqlDialect,
  version: string,
): Omit<StoreSql, "probe"> => ({
  log: `SELECT peer, local, COUNT(*), MAX(seq), SUM(length(core)) FROM ${logTable("events", log)} GROUP BY peer, local`,
  tables: `SELECT tbl, COUNT(*) FROM ${stateTable("state_rows", dialect)} GROUP BY tbl`,
  floors: `SELECT peer, local, seq FROM ${logTable("compaction", log)}`,
  writes: `SELECT status, COUNT(*) FROM ${logTable("operations", log)} GROUP BY status`,
  version,
});

/** One SQLite file, or a runtime with no `ATTACH`: both halves under one prefix. */
const INLINE = statements("inline", "sqlite", "PRAGMA user_version");
/** SQLite with the log in a file of its own, attached under the namespace's name. */
const ATTACHED = statements("attached", "sqlite", `PRAGMA ${ATTACHED_LOG}.user_version`);
const POSTGRES = statements(
  "attached",
  "postgres",
  "SELECT value FROM syncmesh.meta WHERE key = 'version'",
);

/** Every database a mesh is kept in, in the order they are asked for. */
const LAYOUTS: readonly StoreSql[] = [
  { probe: INLINE.log, ...INLINE },
  // the log is named the same in Postgres, so what tells them apart is a pragma of the attached file
  { probe: ATTACHED.version, ...ATTACHED },
  // last, and its failure is the one worth reporting: it is asked of a database that is no other
  { probe: POSTGRES.log, ...POSTGRES },
];

/** Which set of names to use, when the host already knows and would rather not pay for the probe. */
export type StoreDialect = "sqlite" | "postgres";

/**
 * A counted cell as a number.
 *
 * Postgres hands `COUNT(*)` back as a bigint, and a binding may present that as a string; SQLite
 * hands back a number. `Number` reads all three, and anything it cannot read — a NULL `SUM` over
 * no rows, a column that turned out to be bytes — becomes zero rather than a `NaN` that would
 * spread through every total on the panel.
 */
const counted = (cell: SqlRow[number] | undefined): number => {
  const value = Number(cell ?? 0);
  return Number.isFinite(value) ? value : 0;
};

const storeOf = (
  log: readonly SqlRow[],
  tables: readonly SqlRow[],
  floors: readonly SqlRow[],
  writes: readonly SqlRow[],
  version: readonly SqlRow[],
): DevtoolsStore => ({
  version: version[0]?.[0] === undefined ? undefined : counted(version[0][0]),
  log: log.map((row) => ({
    peer: String(row[0]),
    local: counted(row[1]) === 1,
    events: counted(row[2]),
    topSeq: counted(row[3]),
    bytes: counted(row[4]),
  })),
  tables: tables.map((row) => ({ table: String(row[0]), rows: counted(row[1]) })),
  floors: floors.map((row) => ({
    peer: String(row[0]),
    local: counted(row[1]) === 1,
    seq: counted(row[2]),
  })),
  writes: writes.map((row) => ({ status: String(row[0]), count: counted(row[1]) })),
});

export type StoreReader = () => Promise<ResultType<DevtoolsStore, QueryFailed>>;

export function createStoreReader(
  query: NonNullable<Mesh["query"]>,
  hint?: StoreDialect,
): StoreReader {
  const ask = (sql: string) =>
    Result.tryPromise({
      try: () => query(sql),
      catch: (cause: unknown) => new QueryFailed({ sql, cause }),
    });

  /**
   * A statement whose failure is not the panel's failure.
   *
   * The write ledger, the compaction table and the migration marker are each absent from some
   * legitimate mesh, and a `COUNT(*)` that could not run is not a reason to blank a panel whose
   * other four numbers are fine. The log count is the exception and stays hard: without it there
   * is nothing here worth drawing.
   */
  const soft = async (sql: string): Promise<readonly SqlRow[]> => (await ask(sql)).unwrapOr([]);

  const candidates = hint === "postgres" ? LAYOUTS.slice(-1) : LAYOUTS;
  let chosen: StoreSql | undefined;

  const resolve = async (): Promise<ResultType<StoreSql, QueryFailed>> => {
    if (chosen !== undefined) return Result.ok(chosen);
    let refused = new QueryFailed({ sql: INLINE.log, cause: "no database was asked" });
    for (const layout of candidates) {
      const answered = await ask(layout.probe);
      if (answered.isOk()) {
        chosen = layout;
        return Result.ok(layout);
      }
      refused = answered.error;
    }
    return Result.err(refused);
  };

  return async () => {
    const sql = await resolve();
    if (sql.isErr()) return sql;
    const log = await ask(sql.value.log);
    if (log.isErr()) return log;
    const [tables, floors, writes, version] = await Promise.all([
      soft(sql.value.tables),
      soft(sql.value.floors),
      soft(sql.value.writes),
      soft(sql.value.version),
    ]);
    return Result.ok(storeOf(log.value, tables, floors, writes, version));
  };
}
