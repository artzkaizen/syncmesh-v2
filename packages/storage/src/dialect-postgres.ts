import type { CaptureSql, Dialect } from "./dialect.js";
import type { Rung } from "./ladder.js";

import { POSTGRES_DOCS, POSTGRES_DOC_SNAPSHOTS, POSTGRES_DOC_TABLES } from "./dialect-docs.js";
import { POSTGRES_GAPS, POSTGRES_GAP_TABLES } from "./dialect-gaps.js";
import { PG_ARMED, postgresGuard } from "./dialect-guard.js";
import { POSTGRES_OPERATIONS } from "./dialect-operations.js";
import { postgresCell, sqlType } from "./dialect-postgres-cells.js";
import {
  columnSql,
  literal,
  pgRelation,
  sqlIdentifier,
  tableColumns,
  type TableColumns,
} from "./identifiers.js";
import { ladder } from "./ladder.js";
import { namespaceDdl } from "./namespace.js";
import { partitionPlace, placedImage } from "./partition-place.js";
import { rowKeySql } from "./row-key.js";

const CHANGES = "syncmesh.changes";
const META_DDL = `CREATE TABLE IF NOT EXISTS syncmesh.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

/**
 * Where the schema's position is kept: a row, because a schema has no `user_version` to put it
 * in. One database and one `CREATE SCHEMA`, so there is one ladder rather than the two a device
 * gets from its two files.
 */
const VERSION: Rung = {
  read: async (driver) => {
    await driver.run(META_DDL);
    const [row] = await driver.all(`SELECT value FROM syncmesh.meta WHERE key = 'version'`);
    return Number(row?.[0] ?? 0);
  },
  write: (driver, step) =>
    driver.run(
      `INSERT INTO syncmesh.meta (key, value) VALUES ('version', $1)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [String(step)],
    ),
};

/** The logged image in the shared shape: hex bytes, epoch-millisecond timestamps, JSON as text. */
const image = (columns: TableColumns, alias: string, also: readonly string[] = []): string =>
  `json_build_object(${[
    ...columns.map(([, name, column, sql]) => {
      const cell = `${alias}.${sql}`;
      const logged =
        column.def.kind === "blob"
          ? `encode(${cell}, 'hex')`
          : column.def.kind === "timestamp"
            ? `(EXTRACT(EPOCH FROM ${cell}) * 1000)::bigint`
            : column.def.kind === "json"
              ? `${cell}::text`
              : cell;
      return `'${String(name)}', ${logged}`;
    }),
    ...also,
  ].join(", ")})::text`;

/** A transaction-local setting is the guard: `SET LOCAL` dies with the transaction and locks no row across the pool. */
const ARMED = `${PG_ARMED} = '1'`;

const capture: CaptureSql = {
  tableDdl: (table) => {
    const columns = tableColumns(table).map(([key, , column, sql]) => {
      const alone = table.keyColumns === undefined && key === table.primaryKey;
      const constraint = alone ? " PRIMARY KEY" : "";
      return `${sql} ${sqlType(column.def.kind)}${constraint}`;
    });
    const place = partitionPlace(table, { dialect: "postgres" });
    if (place !== undefined) columns.push(...place.columns.map((column) => `${column} TEXT`));
    if (table.keyColumns !== undefined)
      columns.push(`PRIMARY KEY (${rowKeySql(table, "postgres").columns.join(", ")})`);
    return `CREATE TABLE IF NOT EXISTS ${pgRelation(table)} (${columns.join(", ")})`;
  },
  captureDdl: (tables) => {
    const statements = [
      `CREATE TABLE IF NOT EXISTS ${CHANGES} (seq BIGSERIAL PRIMARY KEY, tbl TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, old TEXT, new TEXT)`,
    ];
    for (const table of tables) {
      const name = literal(table.name);
      const { text: key } = rowKeySql(table, "postgres");
      const fn = `syncmesh."capture_${String(table.name)}"`;
      const log = (values: string) =>
        `INSERT INTO ${CHANGES} (tbl, key, op, old, new) VALUES (${name}, ${values});`;
      statements.push(
        `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${ARMED} THEN
            IF TG_OP = 'INSERT' THEN
              ${log(`${key("NEW")}, 'insert', NULL, ${placedImage(image, table, "NEW", "postgres")}`)}
            ELSIF TG_OP = 'UPDATE' THEN
              ${log(`${key("NEW")}, 'update', ${placedImage(image, table, "OLD", "postgres")}, ${placedImage(image, table, "NEW", "postgres")}`)}
            ELSE
              ${log(`${key("OLD")}, 'delete', ${placedImage(image, table, "OLD", "postgres")}, NULL`)}
            END IF;
          END IF;
          RETURN NULL;
        END $$`,
        `CREATE OR REPLACE TRIGGER "syncmesh_${String(table.name)}" AFTER INSERT OR UPDATE OR DELETE ON ${pgRelation(table)} FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      );
    }
    return statements;
  },
  arm: `SET LOCAL syncmesh.armed = '1'`,
  disarm: `SET LOCAL syncmesh.armed = '0'`,
  ...postgresGuard(image),
  selectLog: `SELECT tbl, key, op, old, new FROM ${CHANGES} ORDER BY seq`,
  clearLog: `DELETE FROM ${CHANGES}`,
  stampPartition: (table, pk, partitionColumn) =>
    `UPDATE ${pgRelation(table)} SET ${sqlIdentifier(partitionColumn)} = $1 WHERE ${columnSql(table, pk)} = $2`,
  selectDefaults:
    "SELECT a.attname, pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = to_regclass($1) AND a.attgenerated = ''",
  image,
  defaultImage: (columns, defaults) =>
    `SELECT ${image(columns, "d")} FROM (SELECT ${columns
      .map(([, name, , sql]) => `${defaults.get(name) ?? "NULL"} AS ${sql}`)
      .join(", ")}) AS d`,
};

/** The floor a cursor map sets for this author, from the JSON the caller binds. */
const PG_FLOOR = `COALESCE((SELECT f.value::bigint FROM jsonb_each_text($3::text::jsonb) AS f WHERE f.key = e.peer), 0)`;
const PG_COMPACTABLE = `FROM syncmesh.events e
  WHERE e.local = $1 AND e.hlc_ms < $2 AND e.seq <= ${PG_FLOOR}`;

const POSTGRES_MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE IF NOT EXISTS syncmesh.events (
      peer TEXT NOT NULL,
      seq BIGINT NOT NULL,
      local INTEGER NOT NULL,
      hlc_ms BIGINT NOT NULL,
      hlc_logical INTEGER NOT NULL,
      partition TEXT,
      core BYTEA NOT NULL,
      sig BYTEA,
      PRIMARY KEY (peer, seq, local)
    )`,
    `CREATE INDEX IF NOT EXISTS events_hlc ON syncmesh.events (hlc_ms, hlc_logical)`,
    `CREATE TABLE IF NOT EXISTS syncmesh.state_rows (
      tbl TEXT NOT NULL,
      key TEXT NOT NULL,
      record BYTEA NOT NULL,
      PRIMARY KEY (tbl, key)
    )`,
    `CREATE TABLE IF NOT EXISTS syncmesh.cursors (
      peer TEXT NOT NULL,
      local INTEGER NOT NULL,
      seq BIGINT NOT NULL,
      PRIMARY KEY (peer, local)
    )`,
    `CREATE TABLE IF NOT EXISTS syncmesh.compaction (
      peer TEXT NOT NULL,
      local INTEGER NOT NULL,
      seq BIGINT NOT NULL,
      hlc_ms BIGINT NOT NULL,
      hlc_logical INTEGER NOT NULL,
      PRIMARY KEY (peer, local)
    )`,
  ],
  [
    // one row, or none: the interest this device's cursors are true for (D23). A database that
    // has never held one is unscoped, which is the plain, stronger meaning of a cursor
    `CREATE TABLE IF NOT EXISTS syncmesh.scope (
      id INTEGER PRIMARY KEY CHECK (id = 0),
      scope TEXT NOT NULL
    )`,
  ],
  POSTGRES_DOC_TABLES,
  POSTGRES_DOC_SNAPSHOTS,
  // the holes the log was written with (D39): `dialect-gaps.ts`
  POSTGRES_GAP_TABLES,
];

export const POSTGRES: Dialect = {
  name: "postgres",
  events: {
    insert: `INSERT INTO syncmesh.events
      (peer, seq, local, hlc_ms, hlc_logical, partition, core, sig)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (peer, seq, local) DO NOTHING`,
    selectAll: `SELECT core, local, sig FROM syncmesh.events ORDER BY hlc_ms, hlc_logical, peer, seq`,
    selectRecent: `SELECT peer, seq, local, hlc_ms, hlc_logical, partition, octet_length(core)
      FROM syncmesh.events
      WHERE hlc_ms < $1 OR (hlc_ms = $1 AND hlc_logical < $2)
      ORDER BY hlc_ms DESC, hlc_logical DESC LIMIT $3`,
    selectSince: `SELECT e.core, e.local, e.sig, e.peer, e.seq, e.partition FROM syncmesh.events e
      WHERE e.local = $1
        AND e.seq > COALESCE((SELECT f.value::bigint FROM jsonb_each_text($2::text::jsonb) AS f WHERE f.key = e.peer), 0)
      ORDER BY e.peer, e.seq`,
    selectAfter: `SELECT core, local, sig FROM syncmesh.events
      WHERE peer = $1 AND local = 0 AND seq > $2 ORDER BY seq LIMIT $3`,
    selectStranded: `SELECT core, local, sig FROM syncmesh.events
      WHERE sig IS NULL AND local = 0 AND peer <> $1 ORDER BY peer, seq`,
    selectHas: `SELECT 1 FROM syncmesh.events WHERE peer = $1 AND seq = $2 AND local = $3 LIMIT 1`,
    selectHeld: `SELECT e.peer, e.seq, e.local
      FROM jsonb_to_recordset($1::text::jsonb) AS h(peer text, seq bigint, local integer)
      JOIN syncmesh.events e ON e.peer = h.peer AND e.seq = h.seq AND e.local = h.local`,
    selectStamped: `SELECT e.core, e.local, e.sig
      FROM jsonb_to_recordset($1::text::jsonb) AS h(peer text, ms bigint, logical integer)
      JOIN syncmesh.events e ON e.hlc_ms = h.ms AND e.hlc_logical = h.logical AND e.peer = h.peer
        AND e.local = 0`,
    selectLastSeq: `SELECT MAX(seq) FROM (
      SELECT (SELECT seq FROM syncmesh.events WHERE peer = $1 AND local = $2
        ORDER BY seq DESC LIMIT 1) AS seq
      UNION ALL SELECT seq FROM syncmesh.compaction WHERE peer = $1 AND local = $2) AS u`,
    selectCompactable: `SELECT e.peer, MAX(e.seq), COUNT(*) ${PG_COMPACTABLE} GROUP BY e.peer`,
    selectCompactableStamp: `SELECT e.hlc_ms, e.hlc_logical ${PG_COMPACTABLE} AND e.peer = $4
      ORDER BY e.hlc_ms DESC, e.hlc_logical DESC LIMIT 1`,
    deleteCompactable: `DELETE ${PG_COMPACTABLE}`,
    upsertFloor: `INSERT INTO syncmesh.compaction (peer, local, seq, hlc_ms, hlc_logical)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (peer, local) DO UPDATE SET
        seq = GREATEST(syncmesh.compaction.seq, excluded.seq),
        hlc_logical = CASE
          WHEN excluded.hlc_ms > syncmesh.compaction.hlc_ms THEN excluded.hlc_logical
          WHEN excluded.hlc_ms = syncmesh.compaction.hlc_ms
            THEN GREATEST(syncmesh.compaction.hlc_logical, excluded.hlc_logical)
          ELSE syncmesh.compaction.hlc_logical END,
        hlc_ms = GREATEST(syncmesh.compaction.hlc_ms, excluded.hlc_ms)`,
    selectFloorStamps: `SELECT peer, hlc_ms, hlc_logical FROM syncmesh.compaction WHERE local = 0`,
    selectFloors: `SELECT peer, local, seq FROM syncmesh.compaction`,
    deleteEvent: `DELETE FROM syncmesh.events WHERE peer = $1 AND seq = $2 AND local = $3`,
    selectMaxHlc: `SELECT hlc_ms, hlc_logical FROM (
      SELECT hlc_ms, hlc_logical FROM syncmesh.events
      UNION ALL SELECT hlc_ms, hlc_logical FROM syncmesh.compaction) AS u
      ORDER BY hlc_ms DESC, hlc_logical DESC LIMIT 1`,
  },
  state: {
    upsertRow: `INSERT INTO syncmesh.state_rows (tbl, key, record) VALUES ($1, $2, $3)
      ON CONFLICT (tbl, key) DO UPDATE SET record = excluded.record`,
    upsertCursor: `INSERT INTO syncmesh.cursors (peer, local, seq) VALUES ($1, $2, $3)
      ON CONFLICT (peer, local) DO UPDATE SET seq = excluded.seq`,
    selectRowsAfter: `SELECT tbl, key, record FROM syncmesh.state_rows
      WHERE (tbl, key) > ($1, $2) ORDER BY tbl, key LIMIT $3`,
    selectCursors: `SELECT peer, local, seq FROM syncmesh.cursors`,
    anyCursor: `SELECT 1 FROM syncmesh.cursors LIMIT 1`,
    clearRows: `DELETE FROM syncmesh.state_rows`,
    clearCursors: `DELETE FROM syncmesh.cursors`,
    selectScope: `SELECT scope FROM syncmesh.scope`,
    upsertScope: `INSERT INTO syncmesh.scope (id, scope) VALUES (0, $1)
      ON CONFLICT (id) DO UPDATE SET scope = excluded.scope`,
    clearScope: `DELETE FROM syncmesh.scope`,
    deleteRow: `DELETE FROM syncmesh.state_rows WHERE tbl = $1 AND key = $2`,
  },
  gaps: POSTGRES_GAPS,
  docs: POSTGRES_DOCS,
  capture,
  operations: POSTGRES_OPERATIONS,
  // JSON binds as its text and is cast here: a client whose jsonb serializer is `JSON.stringify`
  // (postgres.js's own) and one whose is not (one Drizzle wrapped) then send the same bytes
  placeholder: (position, kind) => (kind === "json" ? `$${position}::text::jsonb` : `$${position}`),
  cell: postgresCell,
  schema: {
    ddl: META_DDL,
    read: `SELECT value FROM syncmesh.meta WHERE key = 'schema'`,
    write: `INSERT INTO syncmesh.meta (key, value) VALUES ('schema', $1)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    readGuard: `SELECT value FROM syncmesh.meta WHERE key = 'guard'`,
    writeGuard: `INSERT INTO syncmesh.meta (key, value) VALUES ('guard', $1)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    // one database holds the record and the tables, so neither outlives the other
    installed: `SELECT 1`,
  },
  migrate: async (driver) => {
    // before anything else: every name below is qualified into it, including `meta` itself
    for (const sql of namespaceDdl("postgres")) await driver.run(sql);
    await ladder(driver, VERSION, POSTGRES_MIGRATIONS);
  },
};
