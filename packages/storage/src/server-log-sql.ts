import type { SqlDriver } from "./driver.js";

import { logPlacement, logTable, sqliteLogIndex, stateTable } from "./namespace.js";

/**
 * The statements of a server's one log (plan/api-redesign.md, 15.1): the event table with the
 * room each event is in and the order it arrived in, the kept rows with their partition, and the
 * authors that have written in each room. One set per dialect, under the same names.
 *
 * An event in no partition is in the room `""`: a room is compared with `=` everywhere, and an
 * index answers it.
 */
export interface ServerLogSql {
  /** Rows when the event table has the `room` column, none when it has the earlier layout. */
  readonly hasRoom: string;
  /** A row when the log or the kept rows hold anything. */
  readonly anything: string;
  /** Adds the columns, the tables and the indexes; each statement is idempotent. */
  readonly layout: readonly string[];
  /**
   * One event with its room and its arrival number. Binds `(peer, seq, local, hlc_ms,
   * hlc_logical, partition, core, sig, room)` and, on SQLite, `arrival` after them.
   */
  readonly insert: string;
  /**
   * The highest arrival number ever given out, or `NULL`: the log's position. Never lower than it
   * was, whatever a trim has removed since: a position that went back would be given out twice.
   */
  readonly lastArrival: string;
  /** Keeps the highest arrival number given out where a trim cannot remove it. Binds `(arrival)`. */
  readonly keepArrival: string;
  /** Binds `(room, peer)`; a pair already there is left. */
  readonly upsertAuthor: string;
  /** Every `(room, peer)` pair. */
  readonly selectAuthors: string;
  /**
   * `core, local, sig` of the synced events in the rooms named, above per-author cursors, by
   * author then sequence. Binds `(rooms, cursors)`: a JSON array of rooms and a JSON object of
   * cursors. It walks the authors of those rooms and reads each one's run off the index.
   */
  readonly selectSlice: string;
  /** {@link ServerLogSql.selectSlice} over every room. Binds `(cursors)`. */
  readonly selectTail: string;
  /** `core, local, sig` of the local events above per-author cursors. Binds `(cursors)`. */
  readonly selectLocalTail: string;
  /** `core, local, sig` of every synced event in one room, by stamp. Binds `(room)`. */
  readonly selectRoom: string;
  /** One kept row with its partition. Binds `(tbl, key, record, partition)`. */
  readonly upsertRow: string;
  /** `tbl, key, record` of the kept rows named. Binds a JSON array of `[tbl, key]` pairs. */
  readonly selectRows: string;
  /** `tbl, key, record` of every kept row of the tables named. Binds a JSON array of names. */
  readonly selectTables: string;
  /** Keeps the log's lineage id if none is kept. Binds `(epoch)`. */
  readonly keepEpoch: string;
  /** The log's lineage id, one row or none. */
  readonly selectEpoch: string;
  /** Binds `(room, peer, seq)`; a floor is raised and never lowered. */
  readonly upsertFloor: string;
  /** `peer, seq` of one room's floors. Binds `(room)`. */
  readonly selectFloors: string;
  /**
   * `peer, MAX(seq), COUNT(*)` of one room's events at or below per-author ceilings and stamped
   * before a time. Binds `(room, before_ms, ceilings)`.
   */
  readonly selectTrimmable: string;
  /** Deletes what {@link ServerLogSql.selectTrimmable} counted. Same binds. */
  readonly deleteTrimmable: string;
}

const postgres = (): ServerLogSql => {
  const cursor = (bind: string, peer: string) =>
    `COALESCE((SELECT f.value::bigint FROM jsonb_each_text(${bind}::text::jsonb) AS f WHERE f.key = ${peer}), 0)`;
  const run = (after: string) =>
    `JOIN LATERAL (
       SELECT e.core, e.local, e.sig, e.peer, e.seq FROM syncmesh.events e
       WHERE e.room = a.room AND e.peer = a.peer AND e.local = 0 AND e.seq > ${after}
     ) e ON true`;
  const trimmable = `FROM syncmesh.events e
    WHERE e.room = $1 AND e.local = 0 AND e.hlc_ms < $2 AND e.seq <= ${cursor("$3", "e.peer")}`;
  return {
    hasRoom: `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'syncmesh' AND table_name = 'events' AND column_name = 'room'`,
    anything: `SELECT 1 FROM syncmesh.events UNION ALL SELECT 1 FROM syncmesh.state_rows LIMIT 1`,
    layout: [
      `ALTER TABLE syncmesh.events ADD COLUMN IF NOT EXISTS room TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE syncmesh.events ADD COLUMN IF NOT EXISTS arrival BIGINT`,
      `CREATE SEQUENCE IF NOT EXISTS syncmesh.arrival`,
      `CREATE INDEX IF NOT EXISTS events_room ON syncmesh.events (room, peer, seq) WHERE local = 0`,
      `CREATE UNIQUE INDEX IF NOT EXISTS events_arrival ON syncmesh.events (arrival)`,
      `CREATE INDEX IF NOT EXISTS events_local ON syncmesh.events (peer, seq) WHERE local = 1`,
      `CREATE INDEX IF NOT EXISTS events_unsigned ON syncmesh.events (peer) WHERE sig IS NULL AND local = 0`,
      `ALTER TABLE syncmesh.state_rows ADD COLUMN IF NOT EXISTS partition TEXT`,
      `CREATE INDEX IF NOT EXISTS state_rows_partition ON syncmesh.state_rows (partition, tbl, key)`,
      `CREATE TABLE IF NOT EXISTS syncmesh.room_authors (
        room TEXT NOT NULL,
        peer TEXT NOT NULL,
        PRIMARY KEY (room, peer)
      )`,
      `CREATE TABLE IF NOT EXISTS syncmesh.room_floors (
        room TEXT NOT NULL,
        peer TEXT NOT NULL,
        seq BIGINT NOT NULL,
        PRIMARY KEY (room, peer)
      )`,
    ],
    insert: `INSERT INTO syncmesh.events
      (peer, seq, local, hlc_ms, hlc_logical, partition, core, sig, room, arrival)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, nextval('syncmesh.arrival'))
      ON CONFLICT (peer, seq, local) DO NOTHING`,
    // the sequence never goes back, whatever a trim removed; it is the mark on this dialect
    lastArrival: `SELECT GREATEST(
        (SELECT MAX(arrival) FROM syncmesh.events),
        (SELECT last_value FROM syncmesh.arrival WHERE is_called))`,
    keepArrival: `SELECT $1::bigint`,
    upsertAuthor: `INSERT INTO syncmesh.room_authors (room, peer) VALUES ($1, $2)
      ON CONFLICT (room, peer) DO NOTHING`,
    selectAuthors: `SELECT room, peer FROM syncmesh.room_authors`,
    selectSlice: `SELECT e.core, e.local, e.sig FROM syncmesh.room_authors a
      ${run(cursor("$2", "a.peer"))}
      WHERE a.room = ANY(ARRAY(SELECT jsonb_array_elements_text($1::text::jsonb)))
      ORDER BY e.peer, e.seq`,
    selectTail: `SELECT e.core, e.local, e.sig FROM syncmesh.room_authors a
      ${run(cursor("$1", "a.peer"))}
      ORDER BY e.peer, e.seq`,
    selectLocalTail: `SELECT e.core, e.local, e.sig FROM syncmesh.events e
      WHERE e.local = 1 AND e.seq > ${cursor("$1", "e.peer")}
      ORDER BY e.peer, e.seq`,
    selectRoom: `SELECT core, local, sig FROM syncmesh.events
      WHERE room = $1 AND local = 0 ORDER BY hlc_ms, hlc_logical, peer, seq`,
    upsertRow: `INSERT INTO syncmesh.state_rows (tbl, key, record, partition) VALUES ($1, $2, $3, $4)
      ON CONFLICT (tbl, key) DO UPDATE SET record = excluded.record, partition = excluded.partition`,
    selectRows: `SELECT s.tbl, s.key, s.record
      FROM jsonb_array_elements($1::text::jsonb) AS k
      JOIN syncmesh.state_rows s ON s.tbl = k ->> 0 AND s.key = k ->> 1`,
    selectTables: `SELECT tbl, key, record FROM syncmesh.state_rows
      WHERE tbl = ANY(ARRAY(SELECT jsonb_array_elements_text($1::text::jsonb)))`,
    keepEpoch: `INSERT INTO syncmesh.meta (key, value) VALUES ('log-epoch', $1)
      ON CONFLICT (key) DO NOTHING`,
    selectEpoch: `SELECT value FROM syncmesh.meta WHERE key = 'log-epoch'`,
    upsertFloor: `INSERT INTO syncmesh.room_floors (room, peer, seq) VALUES ($1, $2, $3)
      ON CONFLICT (room, peer) DO UPDATE SET seq = GREATEST(syncmesh.room_floors.seq, excluded.seq)`,
    selectFloors: `SELECT peer, seq FROM syncmesh.room_floors WHERE room = $1`,
    selectTrimmable: `SELECT e.peer, MAX(e.seq), COUNT(*) ${trimmable} GROUP BY e.peer`,
    deleteTrimmable: `DELETE ${trimmable}`,
  };
};

const sqlite = (driver: SqlDriver): ServerLogSql => {
  const placement = logPlacement(driver);
  const log = (name: string) => logTable(name, placement);
  const index = sqliteLogIndex(placement);
  const events = log("events");
  const authors = log("room_authors");
  const floors = log("room_floors");
  const rows = stateTable("state_rows");
  const info =
    placement === "inline"
      ? `pragma_table_info('syncmesh_events')`
      : `pragma_table_info('events', 'syncmesh')`;
  const cursor = (bind: string, peer: string) =>
    `COALESCE((SELECT value FROM json_each(${bind}) WHERE key = ${peer}), 0)`;
  const run = (after: string) =>
    `JOIN ${events} AS e ON e.room = a.room AND e.peer = a.peer AND e.local = 0 AND e.seq > ${after}`;
  const trimmable = `FROM ${events}
    WHERE room = ?1 AND local = 0 AND hlc_ms < ?2 AND seq <= ${cursor("?3", `${events}.peer`)}`;
  return {
    hasRoom: `SELECT 1 FROM ${info} WHERE name = 'room'`,
    anything: `SELECT 1 FROM ${events} UNION ALL SELECT 1 FROM ${rows} LIMIT 1`,
    layout: [
      `ALTER TABLE ${events} ADD COLUMN room TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE ${events} ADD COLUMN arrival INTEGER`,
      index("events_room", "events", "(room, peer, seq) WHERE local = 0"),
      index("events_arrival", "events", "(arrival)", { unique: true }),
      index("events_local", "events", "(peer, seq) WHERE local = 1"),
      index("events_unsigned", "events", "(peer) WHERE sig IS NULL AND local = 0"),
      `ALTER TABLE ${rows} ADD COLUMN partition TEXT`,
      `CREATE INDEX IF NOT EXISTS syncmesh_state_rows_partition ON ${rows} (partition, tbl, key)`,
      `CREATE TABLE IF NOT EXISTS ${authors} (
        room TEXT NOT NULL,
        peer TEXT NOT NULL,
        PRIMARY KEY (room, peer)
      )`,
      `CREATE TABLE IF NOT EXISTS ${floors} (
        room TEXT NOT NULL,
        peer TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (room, peer)
      )`,
    ],
    insert: `INSERT OR IGNORE INTO ${events}
      (peer, seq, local, hlc_ms, hlc_logical, partition, core, sig, room, arrival)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    lastArrival: `SELECT MAX(at) FROM (
        SELECT MAX(arrival) AS at FROM ${events}
        UNION ALL
        SELECT CAST(value AS INTEGER) FROM ${log("meta")} WHERE key = 'log-arrival')`,
    keepArrival: `INSERT INTO ${log("meta")} (key, value) VALUES ('log-arrival', ?1)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    upsertAuthor: `INSERT OR IGNORE INTO ${authors} (room, peer) VALUES (?, ?)`,
    selectAuthors: `SELECT room, peer FROM ${authors}`,
    selectSlice: `SELECT e.core, e.local, e.sig FROM ${authors} AS a
      ${run(cursor("?2", "a.peer"))}
      WHERE a.room IN (SELECT value FROM json_each(?1))
      ORDER BY e.peer, e.seq`,
    selectTail: `SELECT e.core, e.local, e.sig FROM ${authors} AS a
      ${run(cursor("?1", "a.peer"))}
      ORDER BY e.peer, e.seq`,
    selectLocalTail: `SELECT core, local, sig FROM ${events}
      WHERE local = 1 AND seq > ${cursor("?1", `${events}.peer`)}
      ORDER BY peer, seq`,
    selectRoom: `SELECT core, local, sig FROM ${events}
      WHERE room = ? AND local = 0 ORDER BY hlc_ms, hlc_logical, peer, seq`,
    upsertRow: `INSERT INTO ${rows} (tbl, key, record, partition) VALUES (?, ?, ?, ?)
      ON CONFLICT (tbl, key) DO UPDATE SET record = excluded.record, partition = excluded.partition`,
    selectRows: `SELECT s.tbl, s.key, s.record FROM json_each(?) AS k
      JOIN ${rows} AS s ON s.tbl = json_extract(k.value, '$[0]') AND s.key = json_extract(k.value, '$[1]')`,
    selectTables: `SELECT tbl, key, record FROM ${rows}
      WHERE tbl IN (SELECT value FROM json_each(?))`,
    keepEpoch: `INSERT OR IGNORE INTO ${log("meta")} (key, value) VALUES ('log-epoch', ?)`,
    selectEpoch: `SELECT value FROM ${log("meta")} WHERE key = 'log-epoch'`,
    upsertFloor: `INSERT INTO ${floors} (room, peer, seq) VALUES (?, ?, ?)
      ON CONFLICT (room, peer) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
    selectFloors: `SELECT peer, seq FROM ${floors} WHERE room = ?`,
    selectTrimmable: `SELECT peer, MAX(seq), COUNT(*) ${trimmable} GROUP BY peer`,
    deleteTrimmable: `DELETE ${trimmable}`,
  };
};

/** The server log's statements in the dialect, and at the placement, of this connection. */
export const serverLogSql = (driver: SqlDriver): ServerLogSql =>
  driver.dialect === "postgres" ? postgres() : sqlite(driver);
