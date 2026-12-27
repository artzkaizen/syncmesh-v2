import { describe, expect, test } from "bun:test";

import { event, A, ACME, B, seq } from "../driver-tests/fixtures.js";
import { openStores } from "../open-stores.js";
import { operationStore } from "../operation-store.js";
import { roomCounts } from "../room-counts.js";
import { rowSyncDdl } from "../row-sync.js";
import { openPair } from "./pair.js";

/** The log and the row states as the build before made them, at the steps it stopped at. */
const earlier = (placed: boolean): readonly string[] => [
  `CREATE TABLE syncmesh.events (peer TEXT NOT NULL, seq INTEGER NOT NULL, local INTEGER NOT NULL,
    hlc_ms INTEGER NOT NULL, hlc_logical INTEGER NOT NULL, partition TEXT, core BLOB NOT NULL, sig BLOB,
    PRIMARY KEY (peer, seq, local)) WITHOUT ROWID`,
  `CREATE INDEX syncmesh.events_hlc ON events (hlc_ms, hlc_logical)`,
  `CREATE TABLE syncmesh.compaction (peer TEXT NOT NULL, local INTEGER NOT NULL, seq INTEGER NOT NULL,
    hlc_ms INTEGER NOT NULL, hlc_logical INTEGER NOT NULL, PRIMARY KEY (peer, local)) WITHOUT ROWID`,
  `CREATE TABLE syncmesh.scope (id INTEGER PRIMARY KEY CHECK (id = 0), scope TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE syncmesh.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE syncmesh.gaps (peer TEXT NOT NULL, local INTEGER NOT NULL, from_seq INTEGER NOT NULL,
    to_seq INTEGER NOT NULL, PRIMARY KEY (peer, local, from_seq)) WITHOUT ROWID`,
  ...(placed
    ? [
        `ALTER TABLE syncmesh.events ADD COLUMN room TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE syncmesh.events ADD COLUMN arrival INTEGER`,
        `CREATE UNIQUE INDEX syncmesh.events_arrival ON events (arrival)`,
        `CREATE TABLE syncmesh.room_authors (room TEXT NOT NULL, peer TEXT NOT NULL, PRIMARY KEY (room, peer))`,
        `CREATE TABLE syncmesh.room_totals (room TEXT PRIMARY KEY, total BIGINT NOT NULL)`,
        `CREATE TRIGGER syncmesh.count_room_events AFTER INSERT ON events WHEN NEW.local = 0 BEGIN
          INSERT INTO room_totals (room, total) VALUES (NEW.room, 1)
          ON CONFLICT (room) DO UPDATE SET total = total + 1; END`,
        `INSERT INTO syncmesh.meta (key, value) VALUES ('room-totals', '1')`,
      ]
    : []),
  `CREATE TABLE syncmesh.operations (id TEXT PRIMARY KEY, peer TEXT NOT NULL, seq INTEGER NOT NULL,
    label TEXT NOT NULL, at_ms INTEGER NOT NULL, hlc_ms INTEGER NOT NULL DEFAULT 0,
    hlc_logical INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, corrected_by TEXT, corrected_reason TEXT)`,
  `CREATE UNIQUE INDEX syncmesh.operations_event ON operations (peer, seq)`,
  `INSERT INTO syncmesh.operations VALUES
    ('op-1', '${A}', 1, 'add', 5, 10, 0, 'applied', NULL, NULL),
    ('op-2', '${A}', 2, 'add', 6, 20, 0, 'superseded', 'srv', 'too low')`,
  `PRAGMA syncmesh.user_version = 2`,
];

const openEarlier = async (placed: boolean) => {
  const driver = await openPair();
  for (const statement of earlier(placed)) await driver.run(statement);
  const written = [
    [A, 1, 10, ACME],
    [A, 2, 20, null],
    [B, 1, 15, ACME],
  ] as const;
  for (const [at, [peer, n, ms, partition]] of written.entries())
    await driver.run(
      `INSERT INTO syncmesh.events (peer, seq, local, hlc_ms, hlc_logical, partition, core, sig${placed ? ", room, arrival" : ""})
       VALUES (?, ?, 0, ?, 0, ?, ?, NULL${placed ? ", ?, ?" : ""})`,
      [peer, n, ms, partition, new Uint8Array([at]), ...(placed ? [partition ?? "", at + 1] : [])],
    );
  return driver;
};

const EVENTS = `SELECT peer, seq, hlc_ms, partition FROM syncmesh.events ORDER BY hlc_ms`;
const HELD = [
  [A, 1, 10, ACME],
  [B, 1, 15, ACME],
  [A, 2, 20, null],
];

describe("a database whose rows say each device's name in full", () => {
  test("a device's is put under numbers as it opens, and reads as it did", async () => {
    const driver = await openEarlier(false);
    (await openStores(driver)).unwrap();
    const ledger = (await operationStore(driver)).unwrap();

    expect(await driver.all(EVENTS)).toEqual(HELD);
    expect(await driver.all(`SELECT COUNT(*) FROM syncmesh.names`)).toEqual([[3]]);
    expect((await ledger.byEvent(A, seq(1))).unwrap()?.id).toBe("op-1");
    expect((await ledger.get("op-2")).unwrap()?.correction).toEqual({
      by: "srv",
      reason: "too low",
    });
    // and what is written after is beside it
    (await ledger.record({ id: "op-3", peer: A, seq: seq(3), label: "add", atMs: 7 })).unwrap();
    (await ledger.correct(A, seq(3), "srv", "again")).unwrap();
    expect((await ledger.byEvent(A, seq(3))).unwrap()?.status).toBe("superseded");
    expect((await operationStore(driver)).isOk()).toBe(true);
  });

  test("a server's keeps its rooms, the order things arrived in, and its count", async () => {
    const driver = await openEarlier(true);
    const stores = (await openStores(driver, { oneCopy: true })).unwrap();
    expect(await driver.all(`SELECT room, arrival FROM syncmesh.events ORDER BY arrival`)).toEqual([
      [ACME, 1],
      ["", 2],
      [ACME, 3],
    ]);
    const entry = { event: event(B, 2, 30, { partition: ACME }), sig: new Uint8Array(64) };
    (await stores.events.append(entry)).unwrap();
    (await stores.events.append(entry)).unwrap();
    expect((await roomCounts(driver)).unwrap().get(String(ACME))).toBe(3);
  });

  test("what an installed schema is known by has not changed with it", () => {
    // a log that was trimmed is refused where this text is another: it cannot be folded again
    expect(rowSyncDdl("sqlite")[0]?.replace(/\s+/g, " ")).toBe(
      "CREATE TABLE IF NOT EXISTS syncmesh_row_sync ( tbl TEXT NOT NULL, key TEXT NOT NULL, peer TEXT NOT NULL, hlc_ms BIGINT NOT NULL, hlc_logical INTEGER NOT NULL, PRIMARY KEY (tbl, key) )",
    );
  });
});
