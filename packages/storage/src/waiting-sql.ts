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
  /**
   * Binds `(peer, seq, room, tag, due_ms, bytes, core, sig, at, payer, stray, kept_ms)`; a write
   * already kept gets the new tag, and leaves the strays when access now stands behind it.
   */
  readonly upsert: string;
  /** Binds `(tbl, key, peer, seq)`; a pair already there is left. */
  readonly upsertRow: string;
  /** `peer, seq, room, bytes, at, tag, payer, stray, kept_ms` of every waiting write, oldest first. */
  readonly selectAll: string;
  /** Forgets that any write waits for the rows named: they arrived. Binds a JSON array of `[tbl, key]`. */
  readonly removeLanded: string;
  /**
   * `core, sig` of the writes that waited for a row and wait for none any longer, oldest first.
   * Binds `(tag)`.
   */
  readonly selectLanded: string;
  /** `tbl, key` of every event writes wait for: the rows whose table name starts with a space. */
  readonly selectAwaited: string;
  /** `key` of the events of one author that writes in one partition wait for. Binds `(tbl, peer)`. */
  readonly selectAwaitedOf: string;
  /** `core, sig` of one waiting write. Binds `(peer, seq)`. */
  readonly selectOne: string;
  /**
   * Of the events sought, `peer, seq, partition, held, top, floor`: whether the log holds each in
   * that partition, the highest sequence its author has there, and the one its room was trimmed
   * to. Binds a JSON array of
   * `[peer, seq, partition, room]`, a partition of `""` standing for none.
   */
  readonly selectPlaced: string;
  /** `core, sig` of one author's writes that wait for any of the rows named. Binds `(rows, peer)`. */
  readonly selectByAuthorRows: string;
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
  /** Binds `(peer, seq, room, tag, hlc_ms, at)`; a blank already recorded is left. */
  readonly insertBlank: string;
  /** Binds `(tbl, key, peer, seq)`. */
  readonly insertBlankRow: string;
  /** `core, local, sig` of the synced entry the log holds at one id. Binds `(peer, seq)`. */
  readonly selectEntry: string;
  /**
   * `tbl, key` of the rows named that a blanked write of one author inserted. Binds a JSON
   * array of `[tbl, key]`, then the author.
   */
  readonly selectBlankRows: string;
  /**
   * `core, local, sig` of the blanks stored after a position of the log, in the rooms named, as
   * the log holds them, oldest first. Binds `(at, rooms)`: a position and a JSON array of rooms.
   */
  readonly selectBlanksSince: string;
  /** `room, COUNT(*)` of the blanks kept. */
  readonly countBlanks: string;
  /** Deletes one room's blank records whose blank the log no longer holds, and what they name. Binds `(room)`. */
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
      payer TEXT NOT NULL DEFAULT '',
      stray INTEGER NOT NULL DEFAULT 0,
      kept_ms BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (peer, seq)
    )`,
    // a database a build before the pools made: the columns are added where they are missing
    `ALTER TABLE syncmesh.waiting ADD COLUMN IF NOT EXISTS payer TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE syncmesh.waiting ADD COLUMN IF NOT EXISTS stray INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE syncmesh.waiting ADD COLUMN IF NOT EXISTS kept_ms BIGINT NOT NULL DEFAULT 0`,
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
      at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (peer, seq)
    )`,
    `ALTER TABLE syncmesh.blanks ADD COLUMN IF NOT EXISTS at BIGINT NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS blanks_room ON syncmesh.blanks (room, at)`,
    `CREATE TABLE IF NOT EXISTS syncmesh.blank_rows (
      tbl TEXT NOT NULL,
      key TEXT NOT NULL,
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      PRIMARY KEY (tbl, key, peer, seq)
    )`,
  ],
  upsert: `INSERT INTO syncmesh.waiting
      (peer, seq, room, tag, due_ms, bytes, core, sig, at, payer, stray, kept_ms)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT (peer, seq) DO UPDATE
      SET tag = excluded.tag, due_ms = excluded.due_ms, stray = excluded.stray`,
  upsertRow: `INSERT INTO syncmesh.waiting_rows (tbl, key, peer, seq) VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING`,
  selectAll: `SELECT peer, seq, room, bytes, at, tag, payer, stray, kept_ms
    FROM syncmesh.waiting ORDER BY at`,
  removeLanded: `DELETE FROM syncmesh.waiting_rows r USING jsonb_array_elements($1::text::jsonb) AS k
    WHERE r.tbl = k ->> 0 AND r.key = k ->> 1`,
  selectLanded: `SELECT w.core, w.sig FROM syncmesh.waiting w
    WHERE w.tag = $1 AND NOT EXISTS
      (SELECT 1 FROM syncmesh.waiting_rows r WHERE r.peer = w.peer AND r.seq = w.seq)
    ORDER BY w.at`,
  selectAwaited: `SELECT DISTINCT tbl, key FROM syncmesh.waiting_rows WHERE substr(tbl, 1, 1) = ' '`,
  selectAwaitedOf: `SELECT DISTINCT key FROM syncmesh.waiting_rows
    WHERE tbl = $1 AND substr(key, 1, 64) = $2`,
  selectOne: `SELECT core, sig FROM syncmesh.waiting WHERE peer = $1 AND seq = $2`,
  selectPlaced: `SELECT k ->> 0, (k ->> 1)::bigint, k ->> 2,
      EXISTS (SELECT 1 FROM syncmesh.events e WHERE e.local = 0 AND e.peer = k ->> 0
        AND e.seq = (k ->> 1)::bigint AND COALESCE(e.partition, '') = k ->> 2),
      (SELECT MAX(e.seq) FROM syncmesh.events e WHERE e.local = 0 AND e.room = k ->> 3
        AND e.peer = k ->> 0 AND COALESCE(e.partition, '') = k ->> 2),
      (SELECT f.seq FROM syncmesh.room_floors f WHERE f.room = k ->> 3 AND f.peer = k ->> 0)
    FROM jsonb_array_elements($1::text::jsonb) AS k`,
  selectByAuthorRows: `SELECT DISTINCT w.core, w.sig, w.at
    FROM jsonb_array_elements($1::text::jsonb) AS k
    JOIN syncmesh.waiting_rows r ON r.tbl = k ->> 0 AND r.key = k ->> 1 AND r.peer = $2
    JOIN syncmesh.waiting w ON w.peer = r.peer AND w.seq = r.seq
    ORDER BY w.at`,
  selectByAuthor: `SELECT core, sig FROM syncmesh.waiting WHERE peer = $1 AND tag = $2 ORDER BY seq`,
  selectByTag: `SELECT core, sig FROM syncmesh.waiting WHERE tag = $1 ORDER BY at`,
  selectDue: `SELECT core, sig FROM syncmesh.waiting WHERE due_ms IS NOT NULL AND due_ms <= $1 ORDER BY at`,
  remove: `DELETE FROM syncmesh.waiting WHERE peer = $1 AND seq = $2`,
  removeRows: `DELETE FROM syncmesh.waiting_rows WHERE peer = $1 AND seq = $2`,
  insertBlank: `INSERT INTO syncmesh.blanks (peer, seq, room, tag, hlc_ms, at)
    VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
  insertBlankRow: `INSERT INTO syncmesh.blank_rows (tbl, key, peer, seq) VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING`,
  selectEntry: `SELECT core, local, sig FROM syncmesh.events
    WHERE peer = $1 AND seq = $2 AND local = 0`,
  selectBlankRows: `SELECT DISTINCT r.tbl, r.key
    FROM jsonb_array_elements($1::text::jsonb) AS k
    JOIN syncmesh.blank_rows r ON r.tbl = k ->> 0 AND r.key = k ->> 1 AND r.peer = $2`,
  selectBlanksSince: `SELECT e.core, e.local, e.sig FROM syncmesh.blanks b
    JOIN syncmesh.events e ON e.peer = b.peer AND e.seq = b.seq AND e.local = 0
    WHERE b.at > $1 AND b.room IN (SELECT jsonb_array_elements_text($2::text::jsonb))
    ORDER BY b.at, b.peer, b.seq`,
  countBlanks: `SELECT room, COUNT(*) FROM syncmesh.blanks GROUP BY room`,
  trimBlankRows: `DELETE FROM syncmesh.blank_rows r USING syncmesh.blanks b
    WHERE b.peer = r.peer AND b.seq = r.seq AND b.room = $1 AND NOT EXISTS
      (SELECT 1 FROM syncmesh.events e WHERE e.peer = b.peer AND e.seq = b.seq AND e.local = 0)`,
  trimBlanks: `DELETE FROM syncmesh.blanks b WHERE b.room = $1 AND NOT EXISTS
    (SELECT 1 FROM syncmesh.events e WHERE e.peer = b.peer AND e.seq = b.seq AND e.local = 0)`,
});

const sqlite = (driver: SqlDriver): WaitingSql => {
  const log = (name: string) => logTable(name, logPlacement(driver));
  const waiting = log("waiting");
  const rows = log("waiting_rows");
  const blanks = log("blanks");
  const named = log("blank_rows");
  const sought = (at: number) => `json_extract(k.value, '$[${String(at)}]')`;
  const pair = sought(0);
  const key = sought(1);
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
        payer TEXT NOT NULL DEFAULT '',
        stray INTEGER NOT NULL DEFAULT 0,
        kept_ms INTEGER NOT NULL DEFAULT 0,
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
        at INTEGER NOT NULL DEFAULT 0,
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
    upsert: `INSERT INTO ${waiting}
        (peer, seq, room, tag, due_ms, bytes, core, sig, at, payer, stray, kept_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (peer, seq) DO UPDATE
        SET tag = excluded.tag, due_ms = excluded.due_ms, stray = excluded.stray`,
    upsertRow: `INSERT OR IGNORE INTO ${rows} (tbl, key, peer, seq) VALUES (?, ?, ?, ?)`,
    selectAll: `SELECT peer, seq, room, bytes, at, tag, payer, stray, kept_ms
      FROM ${waiting} ORDER BY at`,
    removeLanded: `DELETE FROM ${rows} WHERE (tbl, key) IN
      (SELECT ${pair}, ${key} FROM json_each(?) AS k)`,
    selectLanded: `SELECT w.core, w.sig FROM ${waiting} AS w
      WHERE w.tag = ? AND NOT EXISTS
        (SELECT 1 FROM ${rows} AS r WHERE r.peer = w.peer AND r.seq = w.seq)
      ORDER BY w.at`,
    selectAwaited: `SELECT DISTINCT tbl, key FROM ${rows} WHERE substr(tbl, 1, 1) = ' '`,
    selectAwaitedOf: `SELECT DISTINCT key FROM ${rows} WHERE tbl = ? AND substr(key, 1, 64) = ?`,
    selectOne: `SELECT core, sig FROM ${waiting} WHERE peer = ? AND seq = ?`,
    selectPlaced: `SELECT ${sought(0)}, ${sought(1)}, ${sought(2)},
        EXISTS (SELECT 1 FROM ${log("events")} AS e WHERE e.local = 0 AND e.peer = ${sought(0)}
          AND e.seq = ${sought(1)} AND COALESCE(e.partition, '') = ${sought(2)}),
        (SELECT MAX(e.seq) FROM ${log("events")} AS e WHERE e.local = 0 AND e.room = ${sought(3)}
          AND e.peer = ${sought(0)} AND COALESCE(e.partition, '') = ${sought(2)}),
        (SELECT f.seq FROM ${log("room_floors")} AS f
          WHERE f.room = ${sought(3)} AND f.peer = ${sought(0)})
      FROM json_each(?) AS k`,
    selectByAuthorRows: `SELECT DISTINCT w.core, w.sig, w.at FROM json_each(?1) AS k
      JOIN ${rows} AS r ON r.tbl = ${pair} AND r.key = ${key} AND r.peer = ?2
      JOIN ${waiting} AS w ON w.peer = r.peer AND w.seq = r.seq
      ORDER BY w.at`,
    selectByAuthor: `SELECT core, sig FROM ${waiting} WHERE peer = ? AND tag = ? ORDER BY seq`,
    selectByTag: `SELECT core, sig FROM ${waiting} WHERE tag = ? ORDER BY at`,
    selectDue: `SELECT core, sig FROM ${waiting} WHERE due_ms IS NOT NULL AND due_ms <= ? ORDER BY at`,
    remove: `DELETE FROM ${waiting} WHERE peer = ? AND seq = ?`,
    removeRows: `DELETE FROM ${rows} WHERE peer = ? AND seq = ?`,
    insertBlank: `INSERT OR IGNORE INTO ${blanks} (peer, seq, room, tag, hlc_ms, at)
      VALUES (?, ?, ?, ?, ?, ?)`,
    insertBlankRow: `INSERT OR IGNORE INTO ${named} (tbl, key, peer, seq) VALUES (?, ?, ?, ?)`,
    selectEntry: `SELECT core, local, sig FROM ${log("events")}
      WHERE peer = ? AND seq = ? AND local = 0`,
    selectBlankRows: `SELECT DISTINCT r.tbl, r.key FROM json_each(?1) AS k
      JOIN ${named} AS r ON r.tbl = ${pair} AND r.key = ${key} AND r.peer = ?2`,
    selectBlanksSince: `SELECT e.core, e.local, e.sig FROM ${blanks} AS b
      JOIN ${log("events")} AS e ON e.peer = b.peer AND e.seq = b.seq AND e.local = 0
      WHERE b.at > ?1 AND b.room IN (SELECT value FROM json_each(?2))
      ORDER BY b.at, b.peer, b.seq`,
    countBlanks: `SELECT room, COUNT(*) FROM ${blanks} GROUP BY room`,
    trimBlankRows: `DELETE FROM ${named} WHERE (peer, seq) IN
      (SELECT b.peer, b.seq FROM ${blanks} AS b WHERE b.room = ?1 AND NOT EXISTS
        (SELECT 1 FROM ${log("events")} AS e
          WHERE e.peer = b.peer AND e.seq = b.seq AND e.local = 0))`,
    trimBlanks: `DELETE FROM ${blanks} WHERE room = ?1 AND NOT EXISTS
      (SELECT 1 FROM ${log("events")} AS e
        WHERE e.peer = ${blanks}.peer AND e.seq = ${blanks}.seq AND e.local = 0)`,
  };
};

/** The statements in the dialect, and at the placement, of this connection. */
export const waitingSql = (driver: SqlDriver): WaitingSql =>
  driver.dialect === "postgres" ? postgres() : sqlite(driver);
