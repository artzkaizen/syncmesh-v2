import type { OperationSql } from "./dialect.js";
import type { LogPlacement } from "./driver.js";

import { ATTACHED_LOG, logTable, sqliteLogIndex } from "./namespace.js";

/*
 * The write ledger's statements, one set per dialect (book ch. 10).
 *
 * One namespace, spelled the way each runtime can spell it: `syncmesh.operations` in a real
 * schema on Postgres, the same in an attached database on a device, and `syncmesh_operations`
 * where there is one database and no `ATTACH` to be had. Same shapes, same column order, so one
 * decoder reads all three.
 */

/** Joins the one row for each write and holder, which an earlier build kept, into one for each holder. */
const joinRows = (t: (name: string) => string): readonly string[] => [
  `INSERT INTO ${t("acknowledged")} (peer, holder, seq, at_ms)
    SELECT peer, holder, MAX(seq), MAX(at_ms) FROM ${t("receipts")} WHERE true
    GROUP BY peer, holder ON CONFLICT DO NOTHING`,
  `INSERT INTO ${t("vouched")} (peer, holder, seq, incarnation, at_ms)
    SELECT peer, holder, MAX(seq), MAX(incarnation), MAX(at_ms) FROM ${t("vouches")} WHERE true
    GROUP BY peer, holder ON CONFLICT DO NOTHING`,
  `DROP TABLE ${t("receipts")}`,
  `DROP TABLE ${t("vouches")}`,
];

export const sqliteOperations = (log: LogPlacement): OperationSql => {
  const t = (name: string) => logTable(name, log);
  const indexDdl = sqliteLogIndex(log);
  const catalogue = log === "inline" ? "sqlite_master" : `${ATTACHED_LOG}.sqlite_master`;
  const former = log === "inline" ? t("receipts") : "receipts";
  return {
    hasRowPerWrite: `SELECT 1 FROM ${catalogue} WHERE type = 'table' AND name = '${former}'`,
    joinRows: joinRows(t),
    ddl: [
      `CREATE TABLE IF NOT EXISTS ${t("operations")} (
      id TEXT PRIMARY KEY,
      peer TEXT NOT NULL,
      seq INTEGER NOT NULL,
      label TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      hlc_ms INTEGER NOT NULL DEFAULT 0,
      hlc_logical INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      corrected_by TEXT,
      corrected_reason TEXT
    )`,
      indexDdl("operations_event", "operations", "(peer, seq)", { unique: true }),
      // one row for each device that holds something of an author: how far it says it is. A row for
      // each write and holder would say the same thing, and grow by hundreds of bytes a write for
      // every device in the room
      `CREATE TABLE IF NOT EXISTS ${t("acknowledged")} (
      peer TEXT NOT NULL,
      holder TEXT NOT NULL,
      seq INTEGER NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (peer, holder)
    ) WITHOUT ROWID`,
      // signed custody, beside the claims rather than a column on them (D28): a cursor and a
      // signature are different facts with different provenance, and the only way to keep them
      // from being read as one is to keep them from being stored as one
      `CREATE TABLE IF NOT EXISTS ${t("vouched")} (
      peer TEXT NOT NULL,
      holder TEXT NOT NULL,
      seq INTEGER NOT NULL,
      incarnation TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (peer, holder)
    ) WITHOUT ROWID`,
      // a peer's signed refusal, its own table for the same reason vouches are (D32 §4): the
      // strongest negative fact must not be a footnote on the weakest positive one
      `CREATE TABLE IF NOT EXISTS ${t("refusals")} (
      peer TEXT NOT NULL,
      seq INTEGER NOT NULL,
      refuser TEXT NOT NULL,
      reason TEXT NOT NULL,
      verdict TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (peer, seq, refuser)
    )`,
    ],
    insertOp: `INSERT INTO ${t("operations")} (id, peer, seq, label, at_ms, hlc_ms, hlc_logical, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    selectOp: `SELECT id, peer, seq, label, at_ms, status, corrected_by, corrected_reason
    FROM ${t("operations")} WHERE id = ?`,
    selectOpByEvent: `SELECT id, peer, seq, label, at_ms, status, corrected_by, corrected_reason
    FROM ${t("operations")} WHERE peer = ? AND seq = ?`,
    selectUnsettled: `SELECT o.id, o.peer, o.seq, o.label, o.at_ms, o.status, o.corrected_by, o.corrected_reason
      FROM ${t("operations")} o WHERE NOT EXISTS (
        SELECT 1 FROM ${t("acknowledged")} r WHERE r.peer = o.peer AND r.seq >= o.seq
      ) ORDER BY o.at_ms, o.seq`,
    markCorrected: `UPDATE ${t("operations")} SET status = 'superseded', corrected_by = ?, corrected_reason = ?
    WHERE peer = ? AND seq = ?`,
    upsertAcknowledged: `INSERT INTO ${t("acknowledged")} AS held (peer, holder, seq, at_ms)
      SELECT o.peer, ?, o.seq, ? FROM ${t("operations")} o
      WHERE o.peer = ? AND o.seq <= ? ORDER BY o.seq DESC LIMIT 1
      ON CONFLICT (peer, holder) DO UPDATE SET seq = excluded.seq, at_ms = excluded.at_ms
      WHERE excluded.seq > held.seq`,
    selectReceipts: `SELECT holder, at_ms FROM ${t("acknowledged")} WHERE peer = ? AND seq >= ?
      ORDER BY at_ms, holder`,
    selectSoleCustody: `SELECT o.id, o.peer, o.seq, o.label, o.at_ms, o.status, o.corrected_by, o.corrected_reason
      FROM ${t("operations")} o WHERE NOT EXISTS (
        SELECT 1 FROM ${t("vouched")} v WHERE v.peer = o.peer AND v.seq >= o.seq
      ) ORDER BY o.at_ms, o.seq`,
    deleteStaleVouches: `DELETE FROM ${t("vouched")} WHERE holder = ? AND incarnation <> ?`,
    selectNewerVouch: `SELECT DISTINCT incarnation FROM ${t("vouched")}
      WHERE holder = ? AND at_ms > ? AND (peer = ? OR incarnation <> ?)`,
    deleteVouch: `DELETE FROM ${t("vouched")} WHERE holder = ? AND peer = ?`,
    shortenVouch: `UPDATE ${t("vouched")} SET seq = ? WHERE holder = ? AND peer = ? AND seq > ?`,
    insertVouch: `INSERT INTO ${t("vouched")} (peer, holder, seq, incarnation, at_ms)
      SELECT o.peer, ?, o.seq, ?, ? FROM ${t("operations")} o
      WHERE o.peer = ? AND o.seq <= ? ORDER BY o.seq DESC LIMIT 1`,
    selectVouches: `SELECT holder, incarnation, at_ms FROM ${t("vouched")} WHERE peer = ? AND seq >= ?
      ORDER BY at_ms, holder`,
    insertRefusal: `INSERT OR REPLACE INTO ${t("refusals")} (peer, seq, refuser, reason, verdict, at_ms)
      SELECT o.peer, o.seq, ?, ?, ?, ? FROM ${t("operations")} o
      WHERE o.peer = ? AND o.seq = ? AND NOT EXISTS (
        SELECT 1 FROM ${t("vouched")} v WHERE v.peer = o.peer AND v.seq >= o.seq AND v.holder = ?
      )`,
    deleteCoveredRefusals: `DELETE FROM ${t("refusals")} WHERE refuser = ? AND peer = ? AND seq <= ?`,
    selectRefusals: `SELECT refuser, reason, verdict, at_ms FROM ${t("refusals")} WHERE peer = ? AND seq = ?
    ORDER BY refuser`,
    selectAllRefusals: `SELECT peer, seq, refuser, reason, verdict, at_ms FROM ${t("refusals")}
    ORDER BY refuser`,
  };
};

export const POSTGRES_OPERATIONS: OperationSql = {
  hasRowPerWrite: `SELECT 1 WHERE to_regclass('syncmesh.receipts') IS NOT NULL`,
  joinRows: joinRows((name) => logTable(name)),
  ddl: [
    `CREATE TABLE IF NOT EXISTS syncmesh.operations (
      id TEXT PRIMARY KEY,
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      label TEXT NOT NULL,
      at_ms BIGINT NOT NULL,
      hlc_ms BIGINT NOT NULL DEFAULT 0,
      hlc_logical INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      corrected_by TEXT,
      corrected_reason TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS operations_event ON syncmesh.operations (peer, seq)`,
    `CREATE TABLE IF NOT EXISTS syncmesh.acknowledged (
      peer TEXT NOT NULL,
      holder TEXT NOT NULL,
      seq BIGINT NOT NULL,
      at_ms BIGINT NOT NULL,
      PRIMARY KEY (peer, holder)
    )`,
    `CREATE TABLE IF NOT EXISTS syncmesh.vouched (
      peer TEXT NOT NULL,
      holder TEXT NOT NULL,
      seq BIGINT NOT NULL,
      incarnation TEXT NOT NULL,
      at_ms BIGINT NOT NULL,
      PRIMARY KEY (peer, holder)
    )`,
    `CREATE TABLE IF NOT EXISTS syncmesh.refusals (
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      refuser TEXT NOT NULL,
      reason TEXT NOT NULL,
      verdict TEXT NOT NULL,
      at_ms BIGINT NOT NULL,
      PRIMARY KEY (peer, seq, refuser)
    )`,
  ],
  insertOp: `INSERT INTO syncmesh.operations (id, peer, seq, label, at_ms, hlc_ms, hlc_logical, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
  selectOp: `SELECT id, peer, seq, label, at_ms, status, corrected_by, corrected_reason
    FROM syncmesh.operations WHERE id = $1`,
  selectOpByEvent: `SELECT id, peer, seq, label, at_ms, status, corrected_by, corrected_reason
    FROM syncmesh.operations WHERE peer = $1 AND seq = $2`,
  selectUnsettled: `SELECT o.id, o.peer, o.seq, o.label, o.at_ms, o.status, o.corrected_by, o.corrected_reason
    FROM syncmesh.operations o WHERE NOT EXISTS (
      SELECT 1 FROM syncmesh.acknowledged r WHERE r.peer = o.peer AND r.seq >= o.seq
    ) ORDER BY o.at_ms, o.seq`,
  markCorrected: `UPDATE syncmesh.operations SET status = 'superseded', corrected_by = $1, corrected_reason = $2
    WHERE peer = $3 AND seq = $4`,
  upsertAcknowledged: `INSERT INTO syncmesh.acknowledged AS held (peer, holder, seq, at_ms)
    SELECT o.peer, $1, o.seq, $2 FROM syncmesh.operations o
    WHERE o.peer = $3 AND o.seq <= $4 ORDER BY o.seq DESC LIMIT 1
    ON CONFLICT (peer, holder) DO UPDATE SET seq = excluded.seq, at_ms = excluded.at_ms
    WHERE excluded.seq > held.seq`,
  selectReceipts: `SELECT holder, at_ms FROM syncmesh.acknowledged WHERE peer = $1 AND seq >= $2
    ORDER BY at_ms, holder`,
  selectSoleCustody: `SELECT o.id, o.peer, o.seq, o.label, o.at_ms, o.status, o.corrected_by, o.corrected_reason
    FROM syncmesh.operations o WHERE NOT EXISTS (
      SELECT 1 FROM syncmesh.vouched v WHERE v.peer = o.peer AND v.seq >= o.seq
    ) ORDER BY o.at_ms, o.seq`,
  deleteStaleVouches: `DELETE FROM syncmesh.vouched WHERE holder = $1 AND incarnation <> $2`,
  selectNewerVouch: `SELECT DISTINCT incarnation FROM syncmesh.vouched
    WHERE holder = $1 AND at_ms > $2 AND (peer = $3 OR incarnation <> $4)`,
  deleteVouch: `DELETE FROM syncmesh.vouched WHERE holder = $1 AND peer = $2`,
  shortenVouch: `UPDATE syncmesh.vouched SET seq = $1 WHERE holder = $2 AND peer = $3 AND seq > $4`,
  insertVouch: `INSERT INTO syncmesh.vouched (peer, holder, seq, incarnation, at_ms)
    SELECT o.peer, $1, o.seq, $2, $3 FROM syncmesh.operations o
    WHERE o.peer = $4 AND o.seq <= $5 ORDER BY o.seq DESC LIMIT 1`,
  selectVouches: `SELECT holder, incarnation, at_ms FROM syncmesh.vouched WHERE peer = $1 AND seq >= $2
    ORDER BY at_ms, holder`,
  insertRefusal: `INSERT INTO syncmesh.refusals (peer, seq, refuser, reason, verdict, at_ms)
    SELECT o.peer, o.seq, $1, $2, $3, $4 FROM syncmesh.operations o
    WHERE o.peer = $5 AND o.seq = $6 AND NOT EXISTS (
      SELECT 1 FROM syncmesh.vouched v WHERE v.peer = o.peer AND v.seq >= o.seq AND v.holder = $7
    )
    ON CONFLICT (peer, seq, refuser) DO UPDATE SET reason = EXCLUDED.reason, verdict = EXCLUDED.verdict, at_ms = EXCLUDED.at_ms`,
  deleteCoveredRefusals: `DELETE FROM syncmesh.refusals WHERE refuser = $1 AND peer = $2 AND seq <= $3`,
  selectRefusals: `SELECT refuser, reason, verdict, at_ms FROM syncmesh.refusals WHERE peer = $1 AND seq = $2
    ORDER BY refuser`,
  selectAllRefusals: `SELECT peer, seq, refuser, reason, verdict, at_ms FROM syncmesh.refusals
    ORDER BY refuser`,
};
