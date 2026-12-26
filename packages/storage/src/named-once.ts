import type { LogPlacement, SqlDriver } from "./driver.js";

import { ATTACHED_LOG, logTable, sqliteLogIndex } from "./namespace.js";

/*
 * A device's name is 64 letters and a partition's is often 50, and each write said them again in
 * its event, in the index beside it, in the ledger and in the state of its row: about 380 bytes
 * for a note of 100. On SQLite a name is stored once here, and a small number stands for it.
 *
 * The tables go on being read and written under the names and columns they always had. Those are
 * views, and what is written to one is put where it belongs by a trigger.
 */

/** Creates the table of names. */
const namesDdl = (table: string): string =>
  `CREATE TABLE IF NOT EXISTS ${table} (n INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`;

/**
 * Gives a name its number inside a trigger, once. Never by `OR IGNORE`: the statement that fired
 * the trigger decides what a conflict does, and `OR REPLACE` there would give it another number.
 */
const numbered = (table: string, value: string): string =>
  `INSERT INTO ${table} (name) SELECT ${value}
        WHERE ${value} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${table} WHERE name = ${value});`;

/** How a statement and the body of a trigger each name a table of the log. */
const spelled = (log: LogPlacement) => ({
  t: (name: string) => logTable(name, log),
  /** Inside a view or a trigger a name is of the same file, and may not say which. */
  own: (name: string) => (log === "inline" ? logTable(name, log) : name),
  catalogue: log === "inline" ? "sqlite_master" : `${ATTACHED_LOG}.sqlite_master`,
});

/** Whether the log's own `name` is still a table, as an earlier build made it. */
export const isStillTable = (log: LogPlacement, name: string): string => {
  const { catalogue, own } = spelled(log);
  return `SELECT 1 FROM ${catalogue} WHERE type = 'table' AND name = '${own(name)}'`;
};

/** The columns of an event in a server's log besides those every log has. */
const PLACED = ["room", "arrival"] as const;

/** The log's events, as they are stored. `placed`, in the layout of a server's log. */
const entriesDdl = (log: LogPlacement, placed: boolean): string =>
  `CREATE TABLE IF NOT EXISTS ${logTable("entries", log)} (
    author INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    local INTEGER NOT NULL,
    hlc_ms INTEGER NOT NULL,
    hlc_logical INTEGER NOT NULL,
    placed INTEGER,
    core BLOB NOT NULL,
    sig BLOB,
    ${placed ? "room TEXT NOT NULL DEFAULT '', arrival INTEGER," : ""}
    PRIMARY KEY (author, seq, local)
  ) WITHOUT ROWID`;

/** `events` over the entries, and what is done with a row written to it or removed from it. */
export const eventsView = (log: LogPlacement, placed: boolean): readonly string[] => {
  const { t, own } = spelled(log);
  const more = placed ? PLACED.map((column) => `, e.${column}`).join("") : "";
  const given = placed ? ", COALESCE(NEW.room, ''), NEW.arrival" : "";
  return [
    `DROP VIEW IF EXISTS ${t("events")}`,
    `CREATE VIEW ${t("events")} AS
      SELECT a.name AS peer, e.seq, e.local, e.hlc_ms, e.hlc_logical, p.name AS partition,
        e.core, e.sig${more}
      FROM ${own("entries")} AS e
      JOIN ${own("names")} AS a ON a.n = e.author
      LEFT JOIN ${own("names")} AS p ON p.n = e.placed`,
    `CREATE TRIGGER ${t("events_insert")} INSTEAD OF INSERT ON ${own("events")} BEGIN
      ${numbered(own("names"), "NEW.peer")}
      ${numbered(own("names"), "NEW.partition")}
      INSERT OR IGNORE INTO ${own("entries")}
        (author, seq, local, hlc_ms, hlc_logical, placed, core, sig${placed ? ", room, arrival" : ""})
        SELECT n, NEW.seq, NEW.local, NEW.hlc_ms, NEW.hlc_logical,
          (SELECT n FROM ${own("names")} WHERE name = NEW.partition), NEW.core, NEW.sig${given}
        FROM ${own("names")} WHERE name = NEW.peer;
    END`,
    `CREATE TRIGGER ${t("events_delete")} INSTEAD OF DELETE ON ${own("events")} BEGIN
      DELETE FROM ${own("entries")} WHERE seq = OLD.seq AND local = OLD.local
        AND author = (SELECT n FROM ${own("names")} WHERE name = OLD.peer);
    END`,
  ];
};

/** Counts each event a room's log really took in. */
export const roomCounter = (log: LogPlacement): string => {
  const { t, own } = spelled(log);
  return `CREATE TRIGGER IF NOT EXISTS ${t("count_room_events")}
    AFTER INSERT ON ${own("entries")} WHEN NEW.local = 0 BEGIN
    INSERT INTO ${own("room_totals")} (room, total) VALUES (NEW.room, 1)
    ON CONFLICT (room) DO UPDATE SET total = total + 1;
    END`;
};

/** The indexes a server's log is read by. */
export const placedIndexes = (log: LogPlacement): readonly string[] => {
  const index = sqliteLogIndex(log);
  return [
    index("events_room", "entries", "(room, author, seq) WHERE local = 0"),
    index("events_arrival", "entries", "(arrival)", { unique: true }),
    index("events_local", "entries", "(author, seq) WHERE local = 1"),
    index("events_unsigned", "entries", "(author) WHERE sig IS NULL AND local = 0"),
  ];
};

/** The step of the log's ladder that puts a log's events under numbers, whatever layout it is in. */
export const numberEvents =
  (log: LogPlacement) =>
  async (driver: SqlDriver): Promise<readonly string[]> => {
    const { t, own, catalogue } = spelled(log);
    const asked = async (sql: string) => (await driver.all(sql)).length > 0;
    const info =
      log === "inline"
        ? `pragma_table_info('${own("events")}')`
        : `pragma_table_info('events', 'syncmesh')`;
    const placed = await asked(`SELECT 1 FROM ${info} WHERE name = 'room'`);
    const counted = await asked(
      `SELECT 1 FROM ${catalogue} WHERE type = 'trigger' AND name = '${own("count_room_events")}'`,
    );
    const columns = `seq, local, hlc_ms, hlc_logical, core, sig${placed ? ", room, arrival" : ""}`;
    return [
      namesDdl(t("names")),
      entriesDdl(log, placed),
      `INSERT OR IGNORE INTO ${t("names")} (name) SELECT DISTINCT peer FROM ${t("events")}`,
      `INSERT OR IGNORE INTO ${t("names")} (name)
        SELECT DISTINCT partition FROM ${t("events")} WHERE partition IS NOT NULL`,
      `INSERT INTO ${t("entries")} (author, placed, ${columns})
        SELECT (SELECT n FROM ${t("names")} WHERE name = o.peer),
          (SELECT n FROM ${t("names")} WHERE name = o.partition), ${columns}
        FROM ${t("events")} AS o ORDER BY 1, o.seq, o.local`,
      // its indexes and its trigger go with it
      `DROP TABLE ${t("events")}`,
      sqliteLogIndex(log)("events_hlc", "entries", "(hlc_ms, hlc_logical)"),
      ...eventsView(log, placed),
      ...(placed ? placedIndexes(log) : []),
      ...(counted ? [roomCounter(log)] : []),
    ];
  };

/** The names, and the ledger that says the author of each write by its number. */
const ledgerTables = (log: LogPlacement): readonly string[] => {
  const { t } = spelled(log);
  return [
    namesDdl(t("names")),
    `CREATE TABLE IF NOT EXISTS ${t("ledger")} (
      id TEXT PRIMARY KEY,
      author INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      label TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      hlc_ms INTEGER NOT NULL DEFAULT 0,
      hlc_logical INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      corrected_by TEXT,
      corrected_reason TEXT
    )`,
  ];
};

/**
 * The reads that have to miss nothing. They walk the log itself, author by author, and no index of
 * it: a torn page of an index would leave events out with nothing to show for it (D39).
 */
export const wholeReads = (log: LogPlacement) => {
  const { t } = spelled(log);
  return {
    selectAll: `SELECT e.core, e.local, e.sig FROM ${t("names")} AS a
        CROSS JOIN ${t("entries")} AS e ON e.author = a.n
        ORDER BY e.hlc_ms, e.hlc_logical, a.name, e.seq`,
    selectSince: `SELECT e.core, e.local, e.sig, a.name AS peer, e.seq, p.name AS partition
        FROM ${t("names")} AS a
        CROSS JOIN ${t("entries")} AS e ON e.author = a.n AND e.local = ?1
          AND e.seq > COALESCE((SELECT value FROM json_each(?2) WHERE key = a.name), 0)
        LEFT JOIN ${t("names")} AS p ON p.n = e.placed
        ORDER BY a.name, e.seq`,
    selectAfter: `SELECT e.core, e.local, e.sig FROM ${t("names")} AS a
      CROSS JOIN ${t("entries")} AS e ON e.author = a.n AND e.local = 0 AND e.seq > ?2
      WHERE a.name = ?1 ORDER BY e.seq LIMIT ?3`,
    selectStranded: `SELECT e.core, e.local, e.sig FROM ${t("names")} AS a
        CROSS JOIN ${t("entries")} AS e ON e.author = a.n
        WHERE e.sig IS NULL AND e.local = 0 AND a.name <> ? ORDER BY a.name, e.seq`,
  };
};

/** `operations` over that ledger. */
const operationsView = (log: LogPlacement): readonly string[] => {
  const { t, own } = spelled(log);
  return [
    sqliteLogIndex(log)("ledger_event", "ledger", "(author, seq)", { unique: true }),
    `CREATE VIEW IF NOT EXISTS ${t("operations")} AS
      SELECT o.id, a.name AS peer, o.seq, o.label, o.at_ms, o.hlc_ms, o.hlc_logical, o.status,
        o.corrected_by, o.corrected_reason
      FROM ${own("ledger")} AS o JOIN ${own("names")} AS a ON a.n = o.author`,
    `CREATE TRIGGER IF NOT EXISTS ${t("operations_insert")} INSTEAD OF INSERT ON ${own("operations")} BEGIN
      ${numbered(own("names"), "NEW.peer")}
      INSERT INTO ${own("ledger")}
        (id, author, seq, label, at_ms, hlc_ms, hlc_logical, status, corrected_by, corrected_reason)
        SELECT NEW.id, n, NEW.seq, NEW.label, NEW.at_ms, COALESCE(NEW.hlc_ms, 0),
          COALESCE(NEW.hlc_logical, 0), NEW.status, NEW.corrected_by, NEW.corrected_reason
        FROM ${own("names")} WHERE name = NEW.peer;
    END`,
    `CREATE TRIGGER IF NOT EXISTS ${t("operations_update")} INSTEAD OF UPDATE ON ${own("operations")} BEGIN
      UPDATE ${own("ledger")} SET status = NEW.status, corrected_by = NEW.corrected_by,
        corrected_reason = NEW.corrected_reason WHERE id = OLD.id;
    END`,
  ];
};

/** The ledger's tables and its view, each statement idempotent. */
export const operationsDdl = (log: LogPlacement): readonly string[] => [
  ...ledgerTables(log),
  ...operationsView(log),
];

/** Moves a ledger that names its authors in full into the numbered one. */
export const numberOperations = (log: LogPlacement): readonly string[] => {
  const { t } = spelled(log);
  const columns = "seq, label, at_ms, hlc_ms, hlc_logical, status, corrected_by, corrected_reason";
  return [
    ...ledgerTables(log),
    `INSERT OR IGNORE INTO ${t("names")} (name) SELECT DISTINCT peer FROM ${t("operations")}`,
    `INSERT INTO ${t("ledger")} (id, author, ${columns})
      SELECT id, (SELECT n FROM ${t("names")} WHERE name = o.peer), ${columns}
      FROM ${t("operations")} AS o`,
    `DROP TABLE ${t("operations")}`,
    ...operationsView(log),
  ];
};

const ROW_SYNC = "syncmesh_row_sync";

/**
 * The step of the derived half's ladder that puts who wrote each row under a number. The view
 * has the name and the columns of the table `rowSyncDdl` describes, which then finds it there.
 */
export const numberRowSync = async (driver: SqlDriver): Promise<readonly string[]> => {
  const held = await driver.all(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${ROW_SYNC}'`,
  );
  const names = `${ROW_SYNC}_names`;
  const rows = `${ROW_SYNC}_rows`;
  const moved = [
    `INSERT OR IGNORE INTO ${names} (name) SELECT DISTINCT peer FROM ${ROW_SYNC}`,
    `INSERT INTO ${rows} (tbl, key, writer, hlc_ms, hlc_logical)
      SELECT tbl, key, (SELECT n FROM ${names} WHERE name = peer), hlc_ms, hlc_logical FROM ${ROW_SYNC}`,
    `DROP TABLE ${ROW_SYNC}`,
  ];
  return [
    namesDdl(names),
    `CREATE TABLE IF NOT EXISTS ${rows} (
      tbl TEXT NOT NULL,
      key TEXT NOT NULL,
      writer INTEGER NOT NULL,
      hlc_ms BIGINT NOT NULL,
      hlc_logical INTEGER NOT NULL,
      PRIMARY KEY (tbl, key)
    ) WITHOUT ROWID`,
    ...(held.length > 0 ? moved : []),
    `CREATE VIEW ${ROW_SYNC} AS
      SELECT r.tbl, r.key, a.name AS peer, r.hlc_ms, r.hlc_logical
      FROM ${rows} AS r JOIN ${names} AS a ON a.n = r.writer`,
    `CREATE TRIGGER ${ROW_SYNC}_insert INSTEAD OF INSERT ON ${ROW_SYNC} BEGIN
      ${numbered(names, "NEW.peer")}
      INSERT OR REPLACE INTO ${rows} (tbl, key, writer, hlc_ms, hlc_logical)
        SELECT NEW.tbl, NEW.key, n, NEW.hlc_ms, NEW.hlc_logical FROM ${names} WHERE name = NEW.peer;
    END`,
    `CREATE TRIGGER ${ROW_SYNC}_delete INSTEAD OF DELETE ON ${ROW_SYNC} BEGIN
      DELETE FROM ${rows} WHERE tbl = OLD.tbl AND key = OLD.key;
    END`,
  ];
};
