import type { CellValue, ColumnName, TableName } from "@syncmesh/kernel";
import type { ColumnKind, Table } from "@syncmesh/schema";

import type { SqlDialect, SqlDriver, SqlValue } from "./driver.js";
import type { TableColumns } from "./identifiers.js";

import { POSTGRES } from "./dialect-postgres.js";
import { SQLITE, SQLITE_INLINE } from "./dialect-sqlite.js";

export {
  ATTACHED_LOG,
  LOG_TABLES,
  STATE_TABLES,
  logTable,
  namespaceDdl,
  logPlacement,
  sqliteLogIndex,
  stateTable,
} from "./namespace.js";

/*
 * One set of statements per dialect, keyed by the same names, so a store is written once and
 * never interpolates its way from one SQL to another. SQLite keeps its short table names on the
 * device; Postgres gets `_syncmesh_` prefixes because it is the app's own database and `events`
 * is somebody's table.
 */

export interface EventSql {
  readonly insert: string;
  readonly selectAll: string;
  /**
   * The tail by stamp, newest first, with `length(core)` in place of the core itself — one page
   * of headers, over the `hlc` index the log has carried since its first migration.
   *
   * Binds `(hlc_ms, hlc_logical, limit)` in that order in both dialects, which is why SQLite
   * numbers its markers here: an open cursor is a stamp above every stored one, so the caller
   * always binds three and the statement never has two shapes.
   */
  readonly selectRecent: string;
  /** `core, local, sig, peer, seq, partition` above per-author cursors, by author and sequence. */
  readonly selectSince: string;
  /** `core, local, sig` of one author's synced events in order. Binds `(peer, above, most)`. */
  readonly selectAfter: string;
  /**
   * The rows with no signature whose author is not the bound peer — what a device can never send.
   *
   * A predicate rather than a walk, because the answer on a healthy log is no rows and the cost
   * of asking should match: nothing is decoded, nothing is paged, and the audit `openEngine` runs
   * at every boot stays a single statement. Binds `(peer)`.
   */
  readonly selectStranded: string;
  readonly selectHas: string;
  /**
   * Which of a list of events the log holds, as `peer, seq, local` rows: one statement whatever the
   * list's length. Binds `(json)`, the list as a JSON array of `{ peer, seq, local }` objects.
   */
  readonly selectHeld: string;
  /**
   * `core, local, sig` of the synced entries at the stamps named. Binds a JSON array of
   * `{peer, ms, logical}`.
   */
  readonly selectStamped: string;
  /**
   * The highest sequence an author has in the log or under its compaction floor, read off the end
   * of the primary key rather than the author's whole run. Binds `(peer, local)`.
   */
  readonly selectLastSeq: string;
  readonly selectCompactable: string;
  readonly selectCompactableStamp: string;
  readonly deleteCompactable: string;
  readonly upsertFloor: string;
  readonly selectFloors: string;
  /** Per author, the stamp of the newest synced event compaction removed, as `peer, hlc_ms, hlc_logical`. */
  readonly selectFloorStamps: string;
  readonly selectMaxHlc: string;
  /** Deletes one event, recording no floor (D45). Binds `(peer, seq, local)`. */
  readonly deleteEvent: string;
}

/**
 * The gap table (D39): every run of an author's sequences that was absent when a later one landed,
 * so a read can tell a hole the log was written with from one a damaged page made.
 */
export interface GapSql {
  /** Binds `(peer, local, from, to)`; a gap already recorded is left as it is. */
  readonly insert: string;
  /** The recorded gap with the largest start at or below a sequence: binds `(peer, local, seq)`. */
  readonly selectAt: string;
  /** Binds `(peer, local, from)`. */
  readonly delete: string;
  /** Every recorded gap as `peer, local, from, to`, ordered by author and start. */
  readonly selectAll: string;
  /**
   * The floor a snapshot install left below the log's own history (`EventStore.installedBelow`),
   * as a JSON list of `[peer, seq]` pairs in `meta` under `installed`: no row is no floor.
   */
  readonly selectInstalled: string;
  /** Writes that list whole. Binds `(json)`. */
  readonly upsertInstalled: string;
  /**
   * Holds the installed floor until the transaction ends, so two installs raise it one after the
   * other. Only where two connections can write the log at once (Postgres), like {@link lock}.
   */
  readonly lockInstalled?: string;
  /**
   * Holds one author's run in one scope until the transaction ends: binds `(peer, local)`. Only
   * where two connections can append to the same log at once (Postgres); SQLite appends take the
   * driver's turn one at a time, and a second connection that read a stale head is refused at
   * its write. A driver with no `transaction` gets neither, and relies on its
   * caller to append one batch at a time.
   */
  readonly lock?: string;
  /**
   * The first statement of a read that must see the entries and the gaps at one instant, where a
   * transaction alone does not give that (Postgres reads each statement afresh under READ
   * COMMITTED). SQLite's read transaction already holds one snapshot.
   */
  readonly snapshot?: string;
}

export interface StateSql {
  readonly upsertRow: string;
  readonly upsertCursor: string;
  /**
   * One page of the cached rows in key order, after a `(tbl, key)`: binds `(tbl, key, limit)`, and
   * the empty pair `("", "")` starts before every row. A cache of millions loads as pages rather
   * than as one result held whole beside the state it becomes.
   */
  readonly selectRowsAfter: string;
  readonly selectCursors: string;
  readonly anyCursor: string;
  readonly clearRows: string;
  readonly clearCursors: string;
  /** The interest the cursors are true for, one row or none (D23); absent means unscoped. */
  readonly selectScope: string;
  readonly upsertScope: string;
  readonly clearScope: string;
  /** Deletes one cached row (D45). Binds `(tbl, key)`. */
  readonly deleteRow: string;
}

/**
 * The doc log and heads (RFC-0023 §6.2). Entry columns in `SELECT` and `INSERT` order: `author,
 * seq, idx, tbl, key, col, lineage, hlc_ms, hlc_logical, action, undo_of, blob, size, state`.
 */
export interface DocSql {
  /** Idempotent by `(author, seq, idx)`. */
  readonly insertEntry: string;
  readonly selectEntries: string;
  /** One document's entries: binds `tbl, key, col`. */
  readonly selectDocEntries: string;
  /** Binds `state, author, seq, idx`. */
  readonly updateState: string;
  /** Binds `tbl, key, col, adapter, lineage, tail_count, tail_bytes`; a new head starts snapshot-less. */
  readonly upsertHead: string;
  readonly selectHeads: string;
  /** One document's head, in the columns of `selectHeads`. Binds `(tbl, key, col)`. */
  readonly selectHead: string;
  /** `author, MIN(seq)` over the entries no snapshot covers. */
  readonly selectUncovered: string;
  /** Binds `tbl, key, col, adapter, lineage, covers, version, mode, materialised_at`; the tail is recounted after. */
  readonly coverHead: string;
  /** Binds `tail_count, tail_bytes, tbl, key, col`. */
  readonly countTail: string;
  /** Binds `tbl, key, col, lineage, bytes`. */
  readonly upsertSnapshot: string;
  /** Binds `tbl, key, col`; `lineage, bytes`. */
  readonly selectSnapshot: string;
  /** Each deletes one row's documents from the log, the heads and the snapshots (D45). Binds `(tbl, key)`. */
  readonly forgetEntries: string;
  readonly forgetHeads: string;
  readonly forgetSnapshots: string;
}

/**
 * Change capture in one dialect (D20 §3): the table DDL, the log and its triggers, and the four
 * statements a capture runs around the app's own. The logged image is the same shape in every
 * dialect — bytes as lowercase hex, timestamps as epoch milliseconds, JSON as its text — so one
 * decoder reads it back.
 */
/**
 * The one row that records which app schema this database was last opened with.
 *
 * In `meta`, beside the migration version, because they are the same kind of fact — what shape
 * this database is already at — and a second table for the second one would have been a table
 * per question.
 */
export interface SchemaSql {
  /** Creates `meta` where it does not exist. The one statement a launch always runs. */
  readonly ddl: string;
  /** The fingerprint last installed, or no rows on a database that has never been opened. */
  readonly read: string;
  /** Writes it, under this dialect's own placeholder. */
  readonly write: string;
  /** The strict-capture guard last installed ({@link CaptureSql.guardDdl}), or no rows. */
  readonly readGuard: string;
  /** Writes it. */
  readonly writeGuard: string;
  /**
   * A row when the database the app's tables live in holds an install, none when it does not.
   *
   * The fingerprint is kept with the log, so on SQLite it outlives a state file deleted on its
   * own; a log that says "installed" over an empty state file would otherwise fold into tables
   * that are not there.
   */
  readonly installed: string;
}

/**
 * What the strict guard does with a write to one synced table made with capture at rest:
 * `refuse` it, `stage` it for `stagedChangeSource` to sweep into an event (RFC-0025), or let it
 * through unseen (`off`).
 */
export type GuardMode = "refuse" | "stage" | "off";

/**
 * The staged-changes queue (RFC-0025): one row per unarmed write to a staged table — `tbl, op,
 * key, part, old, new`, the images in the capture log's encoding — numbered in arrival order and
 * marked with the sweep that took it.
 */
export interface StagedSql {
  /** The queue and its index, where they are missing; idempotent. */
  readonly ddl: readonly string[];
  /** Deletes every row a sweep at or below bind 1 took: those are in the log. */
  readonly forget: string;
  /** The newest sweep any row in the queue carries, or `NULL`. */
  readonly newest: string;
  /** Marks every row no sweep has taken with sweep bind 1. */
  readonly claim: string;
  /** `tbl, op, key, part, old, new, sweep` of every row a sweep above bind 1 took, by sweep then arrival. */
  readonly read: string;
  /** How many rows the queue holds, taken or not. */
  readonly depth: string;
}

export interface CaptureSql {
  /** `CREATE TABLE IF NOT EXISTS` for a synced table: its columns plus the one that holds a row's partition, only the key constrained. */
  readonly tableDdl: (table: Table) => string;
  /** The log and one trigger set per table; idempotent, so installing twice is installing once. */
  readonly captureDdl: (tables: readonly Table[]) => readonly string[];
  /** Triggers log only between these two, inside the transaction. */
  readonly arm: string;
  readonly disarm: string;
  /**
   * The strict-capture guard (gaps U5): per table, by its {@link GuardMode}, a trigger set that
   * refuses a write made with capture at rest — and on Postgres a `TRUNCATE` at any time but the
   * fold's — or one that files it in the staged-changes queue (RFC-0025), or the statements that
   * drop both. Run after {@link CaptureSql.captureDdl}.
   */
  readonly guardDdl: (
    tables: readonly Table[],
    mode: (table: Table) => GuardMode,
  ) => readonly string[];
  /** Drops the strict guard from one table, whether or not it carries one. */
  readonly unguardDdl: (table: TableName, on?: string) => readonly string[];
  /** One row per table that carries a strict guard now: its name, in the first cell. */
  readonly guardedTables: string;
  /**
   * The fold's own writes into the app's tables pass the guard between these two, inside the
   * transaction; capture already armed stays armed.
   */
  readonly fold: string;
  readonly unfold: string;
  /** What `fold` and `unfold` need to exist, for a projection over tables capture was never installed on. */
  readonly guardRow: readonly string[];
  /** The staged-changes queue a staged table's guard files into (RFC-0025). */
  readonly staged: StagedSql;
  /** `tbl, key, op, old, new` in log order. */
  readonly selectLog: string;
  readonly clearLog: string;
  /** Stamps the partition (bind 1) onto the row with this key (bind 2), guard at rest. */
  readonly stampPartition: (table: Table, pk: ColumnName, partitionColumn: string) => string;
  /** `name, expression` for each column of the table (bind 1) that declares a SQL `DEFAULT`, as the database stores the expression. */
  readonly selectDefaults: string;
  /**
   * One row, one cell: the image the triggers would log for these columns holding their defaults,
   * in the same encoding. The expressions are the catalog's own text from `selectDefaults`, never
   * a caller's; a column missing from `defaults` reads as `NULL`.
   */
  readonly defaultImage: (columns: TableColumns, defaults: ReadonlyMap<string, string>) => string;
  /** The image the triggers log of a row, read from `alias`: what a row that was never logged is read by. */
  readonly image: (columns: TableColumns, alias: string) => string;
}

/**
 * The write's durable record and its custody receipts (book ch. 10): what survives kill-9 so a
 * caller can look an ambiguous outcome up instead of retrying into a duplicate.
 */
export interface OperationSql {
  /** Every table and index of the ledger; idempotent, run on open. */
  readonly ddl: readonly string[];
  /** What brings a ledger an earlier build made to this one, before `ddl` runs. */
  readonly upgrades: readonly {
    /** One row where the ledger is still as it was. */
    readonly earlier: string;
    readonly steps: readonly string[];
  }[];
  /** `id, peer, seq, label, at_ms, status`. */
  readonly insertOp: string;
  /** The full row by op id. */
  readonly selectOp: string;
  /** The full row by the event it became — `peer, seq`. */
  readonly selectOpByEvent: string;
  /** Every op no peer has claimed custody of yet, oldest first. */
  readonly selectUnsettled: string;
  /** Every op no peer has **signed** for, oldest first — what licenses nothing while it is listed (D28). */
  readonly selectSoleCustody: string;
  /** `corrected_by, corrected_reason, peer, seq` — the displaced write learns why (ch. 20). */
  readonly markCorrected: string;
  /** `holder, at_ms, author, through_seq`: how far the holder's cursor covers, never back. */
  readonly upsertAcknowledged: string;
  /** `holder, at_ms` per receipt of one event — `peer, seq`. */
  readonly selectReceipts: string;
  /**
   * `holder, incarnation`: forgets every vouch a holder made under a lineage it no longer has.
   *
   * Run before each insert, so learning that a peer rebuilt its store is what takes away the
   * custody it claimed with the store it lost. This is the whole reason a receipt carries an
   * incarnation at all — without it a wiped relay goes on counting as a holder forever.
   */
  readonly deleteStaleVouches: string;
  /**
   * `holder, at_ms, author, incarnation`: the incarnations this holder vouched under after `at_ms`,
   * for `author` or under another incarnation. A row under the same incarnation is a newer receipt,
   * and the older one arriving late is not written; a row under another one is a lineage the
   * incoming receipt contradicts, whose clock is no order between them (D32).
   */
  readonly selectNewerVouch: string;
  /** `holder, author`: what this holder signed for `author` before, which its next one replaces. */
  readonly deleteVouch: string;
  /**
   * `held, holder, author, held`: a holder's vouch for `author` ends where what it proved it holds
   * now ends, whenever it signed it — its log came back shorter under the same lineage
   * (`retireLineages`, D28 §2).
   */
  readonly shortenVouch: string;
  /** `holder, incarnation, at_ms, author, through_seq`: the last op the signature covers. */
  readonly insertVouch: string;
  /** `holder, incarnation, at_ms` per vouch of one event — `peer, seq`. */
  readonly selectVouches: string;
  /**
   * `refuser, reason, verdict, at_ms, author, seq, refuser`: one refusal of one op (D32),
   * replacing that refuser's earlier verdict, and skipped once the refuser has signed for it.
   */
  readonly insertRefusal: string;
  /** `holder, author, through_seq`: a holder's custody retires its own refusals at or below it. */
  readonly deleteCoveredRefusals: string;
  /** `refuser, reason, verdict, at_ms` per refusal of one event — `peer, seq`. */
  readonly selectRefusals: string;
  /** `peer, seq, refuser, reason, verdict, at_ms` for every refusal held. */
  readonly selectAllRefusals: string;
}

export interface Dialect {
  readonly name: SqlDialect;
  readonly events: EventSql;
  readonly gaps: GapSql;
  readonly state: StateSql;
  readonly docs: DocSql;
  readonly capture: CaptureSql;
  readonly operations: OperationSql;
  /**
   * The bind marker for the 1-based position — `?` or `$n` — of a value for a column of `kind`:
   * Postgres binds a `json` value as text and casts it.
   */
  readonly placeholder: (position: number, kind?: ColumnKind) => string;
  /** A cell in the form the column's SQL type holds it in this dialect. */
  readonly cell: (kind: ColumnKind, cell: CellValue) => SqlValue;
  /** Brings the mesh's own tables up to date; a no-op when they already are. */
  readonly migrate: (driver: SqlDriver) => Promise<void>;
  /**
   * Where the app-schema fingerprint lives, so a launch that changed nothing installs nothing.
   *
   * The engine's own tables are versioned by {@link SqlDialect.migrate}; these are the ones
   * derived from the *app's* manifest — a table and a trigger set per synced table — which have
   * no version to compare because they are whatever the manifest currently says. The fingerprint
   * is that: identical text means an identical shape, and nothing to do.
   */
  readonly schema: SchemaSql;
}

export const driverDialect = (driver: Pick<SqlDriver, "dialect" | "log">): Dialect => {
  if (driver.dialect === "postgres") return POSTGRES;
  return driver.log === "inline" ? SQLITE_INLINE : SQLITE;
};

export { POSTGRES, SQLITE, SQLITE_INLINE };
