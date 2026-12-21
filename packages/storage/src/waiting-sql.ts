import type { SqlDriver } from "./driver.js";

import { logPlacement, logTable } from "./namespace.js";

/**
 * The statements of what a one-copy server keeps beside its log about writes it did not take
 * (plan/api-redesign.md, 15.1 part 5): the writes that wait, the rows each waits for, and the
 * blanks it issued with the rows each names. One set per dialect, under the same names.
 */
export interface WaitingSql {
  /** The tables and indexes; each statement is idempotent. */
  readonly layout: readonly string[];
  /** Binds `(peer, seq, room, tag, due_ms, bytes, core, sig, at)`; a write already kept gets the new tag. */
  readonly upsert: string;
  /** Binds `(tbl, key, peer, seq)`; a pair already there is left. */
  readonly upsertRow: string;
  /** `peer, seq, room, bytes, at` of every waiting write, oldest first. */
  readonly selectAll: string;
  /** `core, sig` of the waiting writes that wait for any of the rows named. Binds a JSON array of `[tbl, key]`. */
  readonly selectByRows: string;
  /** `core, sig` of one author's writes that wait under one tag. Binds `(peer, tag)`. */
  readonly selectByAuthor: string;
  /** `core, sig` of the writes that wait under one tag. Binds `(tag)`. */
  readonly selectByTag: string;
  /** `core, sig` of the writes whose time has come. Binds `(now_ms)`. */
  readonly selectDue: string;
  /** Binds `(peer, seq)`. */
  readonly remove: string;
  /** Binds `(peer, seq)`. */
  readonly removeRows: string;
  /** Binds `(peer, seq, room, tag, hlc_ms)`; a blank already recorded is left. */
  readonly insertBlank: string;
  /** Binds `(tbl, key, peer, seq)`. */
  readonly insertBlankRow: string;
  /** `tag` of one blank, one row or none. Binds `(peer, seq)`. */
  readonly selectBlank: string;
  /** `core, local, sig` of the synced entry the log holds at one id. Binds `(peer, seq)`. */
  readonly selectEntry: string;
  /** `tbl, key` of the rows named that a blank names. Binds a JSON array of `[tbl, key]`. */
  readonly selectBlankRows: string;
  /** `room, COUNT(*)` of the blanks kept. */
  readonly countBlanks: string;
  /** Deletes one room's blanks stamped before a time, and what they name. Binds `(room, before_ms)`. */
  readonly trimBlankRows: string;
  readonly trimBlanks: string;
}

const postgres = (): WaitingSql => ({
  layout: [
    `CREATE TABLE IF NOT EXISTS syncmesh.waiting (
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      room TEXT NOT NULL,
      tag TEXT NOT NULL,
      due_ms BIGINT,
      bytes INTEGER NOT NULL,
      core BYTEA NOT NULL,
      sig BYTEA NOT NULL,
      at BIGINT NOT NULL,
      PRIMARY KEY (peer, seq)
    )`,
    `CREATE INDEX IF NOT EXISTS waiting_tag ON syncmesh.waiting (tag, peer)`,
    `CREATE TABLE IF NOT EXISTS syncmesh.waiting_rows (
      tbl TEXT NOT NULL,
      key TEXT NOT NULL,
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      PRIMARY KEY (tbl, key, peer, seq)
    )`,
    `CREATE TABLE IF NOT EXISTS syncmesh.blanks (
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      room TEXT NOT NULL,
      tag TEXT NOT NULL,
      hlc_ms BIGINT NOT NULL,
      PRIMARY KEY (peer, seq)
    )`,
    `CREATE INDEX IF NOT EXISTS blanks_room ON syncmesh.blanks (room, hlc_ms)`,
    `CREATE TABLE IF NOT EXISTS syncmesh.blank_rows (
      tbl TEXT NOT NULL,
      key TEXT NOT NULL,
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      PRIMARY KEY (tbl, key, peer, seq)
    )`,
  ],
  upsert: `INSERT INTO syncmesh.waiting (peer, seq, room, tag, due_ms, bytes, core, sig, at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (peer, seq) DO UPDATE SET tag = excluded.tag, due_ms = excluded.due_ms`,
  upsertRow: `INSERT INTO syncmesh.waiting_rows (tbl, key, peer, seq) VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING`,
  selectAll: `SELECT peer, seq, room, bytes, at FROM syncmesh.waiting ORDER BY at`,
  selectByRows: `SELECT DISTINCT w.core, w.sig, w.at
    FROM jsonb_array_elements($1::text::jsonb) AS k
    JOIN syncmesh.waiting_rows r ON r.tbl = k ->> 0 AND r.key = k ->> 1
    JOIN syncmesh.waiting w ON w.peer = r.peer AND w.seq = r.seq
    ORDER BY w.at`,
  selectByAuthor: `SELECT core, sig FROM syncmesh.waiting WHERE peer = $1 AND tag = $2 ORDER BY seq`,
  selectByTag: `SELECT core, sig FROM syncmesh.waiting WHERE tag = $1 ORDER BY at`,
  selectDue: `SELECT core, sig FROM syncmesh.waiting WHERE due_ms IS NOT NULL AND due_ms <= $1 ORDER BY at`,
  remove: `DELETE FROM syncmesh.waiting WHERE peer = $1 AND seq = $2`,
  removeRows: `DELETE FROM syncmesh.waiting_rows WHERE peer = $1 AND seq = $2`,
  insertBlank: `INSERT INTO syncmesh.blanks (peer, seq, room, tag, hlc_ms) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT DO NOTHING`,
  insertBlankRow: `INSERT INTO syncmesh.blank_rows (tbl, key, peer, seq) VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING`,
  selectBlank: `SELECT tag FROM syncmesh.blanks WHERE peer = $1 AND seq = $2`,
  selectEntry: `SELECT core, local, sig FROM syncmesh.events
    WHERE peer = $1 AND seq = $2 AND local = 0`,
  selectBlankRows: `SELECT DISTINCT r.tbl, r.key
    FROM jsonb_array_elements($1::text::jsonb) AS k
    JOIN syncmesh.blank_rows r ON r.tbl = k ->> 0 AND r.key = k ->> 1`,
  countBlanks: `SELECT room, COUNT(*) FROM syncmesh.blanks GROUP BY room`,
  trimBlankRows: `DELETE FROM syncmesh.blank_rows r USING syncmesh.blanks b
    WHERE b.peer = r.peer AND b.seq = r.seq AND b.room = $1 AND b.hlc_ms < $2`,
  trimBlanks: `DELETE FROM syncmesh.blanks WHERE room = $1 AND hlc_ms < $2`,
});

const sqlite = (driver: SqlDriver): WaitingSql => {
  const log = (name: string) => logTable(name, logPlacement(driver));
  const waiting = log("waiting");
  const rows = log("waiting_rows");
  const blanks = log("blanks");
  const named = log("blank_rows");
  const pair = `json_extract(k.value, '$[0]')`;
  const key = `json_extract(k.value, '$[1]')`;
  return {
    layout: [
      `CREATE TABLE IF NOT EXISTS ${waiting} (
        peer TEXT NOT NULL,
        seq INTEGER NOT NULL,
        room TEXT NOT NULL,
        tag TEXT NOT NULL,
        due_ms INTEGER,
        bytes INTEGER NOT NULL,
        core BLOB NOT NULL,
        sig BLOB NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (peer, seq)
      )`,
      `CREATE TABLE IF NOT EXISTS ${rows} (
        tbl TEXT NOT NULL,
        key TEXT NOT NULL,
        peer TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (tbl, key, peer, seq)
      )`,
      `CREATE TABLE IF NOT EXISTS ${blanks} (
        peer TEXT NOT NULL,
        seq INTEGER NOT NULL,
        room TEXT NOT NULL,
        tag TEXT NOT NULL,
        hlc_ms INTEGER NOT NULL,
        PRIMARY KEY (peer, seq)
      )`,
      `CREATE TABLE IF NOT EXISTS ${named} (
        tbl TEXT NOT NULL,
        key TEXT NOT NULL,
        peer TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (tbl, key, peer, seq)
      )`,
    ],
    upsert: `INSERT INTO ${waiting} (peer, seq, room, tag, due_ms, bytes, core, sig, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (peer, seq) DO UPDATE SET tag = excluded.tag, due_ms = excluded.due_ms`,
    upsertRow: `INSERT OR IGNORE INTO ${rows} (tbl, key, peer, seq) VALUES (?, ?, ?, ?)`,
    selectAll: `SELECT peer, seq, room, bytes, at FROM ${waiting} ORDER BY at`,
    selectByRows: `SELECT DISTINCT w.core, w.sig, w.at FROM json_each(?) AS k
      JOIN ${rows} AS r ON r.tbl = ${pair} AND r.key = ${key}
      JOIN ${waiting} AS w ON w.peer = r.peer AND w.seq = r.seq
      ORDER BY w.at`,
    selectByAuthor: `SELECT core, sig FROM ${waiting} WHERE peer = ? AND tag = ? ORDER BY seq`,
    selectByTag: `SELECT core, sig FROM ${waiting} WHERE tag = ? ORDER BY at`,
    selectDue: `SELECT core, sig FROM ${waiting} WHERE due_ms IS NOT NULL AND due_ms <= ? ORDER BY at`,
    remove: `DELETE FROM ${waiting} WHERE peer = ? AND seq = ?`,
    removeRows: `DELETE FROM ${rows} WHERE peer = ? AND seq = ?`,
    insertBlank: `INSERT OR IGNORE INTO ${blanks} (peer, seq, room, tag, hlc_ms) VALUES (?, ?, ?, ?, ?)`,
    insertBlankRow: `INSERT OR IGNORE INTO ${named} (tbl, key, peer, seq) VALUES (?, ?, ?, ?)`,
    selectBlank: `SELECT tag FROM ${blanks} WHERE peer = ? AND seq = ?`,
    selectEntry: `SELECT core, local, sig FROM ${log("events")}
      WHERE peer = ? AND seq = ? AND local = 0`,
    selectBlankRows: `SELECT DISTINCT r.tbl, r.key FROM json_each(?) AS k
      JOIN ${named} AS r ON r.tbl = ${pair} AND r.key = ${key}`,
    countBlanks: `SELECT room, COUNT(*) FROM ${blanks} GROUP BY room`,
    trimBlankRows: `DELETE FROM ${named} WHERE (peer, seq) IN
      (SELECT peer, seq FROM ${blanks} WHERE room = ?1 AND hlc_ms < ?2)`,
    trimBlanks: `DELETE FROM ${blanks} WHERE room = ?1 AND hlc_ms < ?2`,
  };
};

/** The statements in the dialect, and at the placement, of this connection. */
export const waitingSql = (driver: SqlDriver): WaitingSql =>
  driver.dialect === "postgres" ? postgres() : sqlite(driver);
