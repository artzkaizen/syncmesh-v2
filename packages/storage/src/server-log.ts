import type { Coverage, RowWrite, StoreFailure, StoredEvent, WriteKeys } from "@syncmesh/engine";
import type { PartitionKey, PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";

import { StateCorrupt, StoreFailure as Failure } from "@syncmesh/engine";
import { parsePeerId, topPartition } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { encodeEventCore, unpackRecord } from "@syncmesh/wire";

import type { SqlDriver, SqlRow, SqlValue } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { insertRows } from "./many-rows.js";
import { serverLogSql } from "./server-log-sql.js";
import { attempt, inTransaction, onConnection, parseSeqCell } from "./sql.js";

/**
 * The database holds a sync log in the layout a server kept before it kept one copy
 * (plan/api-redesign.md, 15.1): events with no room and no arrival order. This build reads the
 * one-copy layout only and migrates nothing.
 */
export class OldLogLayout extends TaggedError("OldLogLayout")<{ message: string }> {}

const OLD_LAYOUT =
  "this database holds a syncmesh log written before the server kept one copy: its events have no room and no arrival order, and this build does not migrate them. Start the server on an empty database, or drop the `syncmesh` schema (on SQLite, the `syncmesh` tables) of a development database and start again";

/** The room an event is in: its top-level partition, or `""` for an event in none. */
export const eventRoom = (partition: PartitionKey | undefined): string =>
  partition === undefined ? "" : topPartition(partition);

/**
 * Gives the event table, the kept rows and the authors per room the one-copy layout
 * (plan/api-redesign.md, 15.1) on a database whose base tables exist. A database that already
 * holds events or rows in the earlier layout is refused with {@link OldLogLayout}, in a sentence.
 */
export function installServerLog(
  driver: SqlDriver,
): Promise<Result<void, StoreFailure | OldLogLayout>> {
  const sql = serverLogSql(driver);
  return Result.gen(async function* () {
    const placed = yield* Result.await(
      attempt("the log's layout could not be read", () => driver.all(sql.hasRoom)),
    );
    if (placed.length > 0) return Result.ok(undefined);
    const held = yield* Result.await(
      attempt("the log's layout could not be read", () => driver.all(sql.anything)),
    );
    if (held.length > 0) return Result.err(new OldLogLayout({ message: OLD_LAYOUT }));
    return attempt("the one-copy layout could not be installed", () =>
      inTransaction(driver, async () => {
        for (const statement of sql.layout) await driver.run(statement);
      }),
    );
  });
}

const eventRow = ({ event, core, sig }: StoredEvent): SqlValue[] => [
  event.peerId,
  event.seqNum,
  event.local === true ? 1 : 0,
  event.hlc[0].epochMilliseconds,
  event.hlc[1],
  event.partition ?? null,
  core ?? encodeEventCore(event),
  sig ?? null,
  eventRoom(event.partition),
];

/**
 * Inserts events with the room each is in and the order they arrived in, and records each
 * author under the rooms it wrote in. Run inside the append's transaction: one process writes
 * the log, one transaction at a time, so arrival order is commit order.
 */
export async function insertPlaced(
  driver: SqlDriver,
  entries: readonly StoredEvent[],
): Promise<void> {
  if (entries.length === 0) return;
  const sql = serverLogSql(driver);
  const rows = entries.map(eventRow);
  if (driver.dialect !== "postgres") {
    const last = Number((await driver.all(sql.lastArrival))[0]?.[0] ?? 0);
    for (const [at, row] of rows.entries()) row.push(last + at + 1);
    // kept beside the log: a trim of the newest events must not hand their numbers out again
    await driver.run(sql.keepArrival, [String(last + rows.length)]);
  }
  await insertRows(driver, sql.insert, rows);
  const pairs = new Map<string, readonly [string, string]>();
  for (const { event } of entries) {
    if (event.local === true) continue;
    const room = eventRoom(event.partition);
    pairs.set(`${room}\u0000${event.peerId}`, [room, event.peerId]);
  }
  await insertRows(driver, sql.upsertAuthor, [...pairs.values()]);
}

/** One kept row as the one-copy layout stores it: the record, and the partition it is in. */
export const placedRow = (
  { table, key, record }: RowWrite,
  pack: (r: RowWrite["record"]) => Uint8Array,
) => [table, key, pack(record), record.partition ?? null] satisfies SqlValue[];

/**
 * The kept rows named, in one read: what an engine that loads rows on demand asks before a
 * batch. A row that will not decode is `StateCorrupt`.
 */
export function loadRows(
  driver: SqlDriver,
  keys: WriteKeys,
): Promise<Result<readonly RowWrite[], StoreFailure | StateCorrupt>> {
  const pairs: [TableName, RowKey][] = [];
  for (const [table, set] of keys) for (const key of set) pairs.push([table, key]);
  if (pairs.length === 0) return Promise.resolve(Result.ok([]));
  const { selectRows } = serverLogSql(driver);
  return Result.gen(async function* () {
    const rows = yield* Result.await(
      attempt("the kept rows could not be read", () =>
        driver.all(selectRows, [JSON.stringify(pairs)]),
      ),
    );
    return Result.all(rows.map(decodeRow));
  });
}

/** Every kept row of the tables named: what an engine that loads rows on demand keeps whole. */
export function loadTables(
  driver: SqlDriver,
  tables: readonly TableName[],
): Promise<Result<readonly RowWrite[], StoreFailure | StateCorrupt>> {
  if (tables.length === 0) return Promise.resolve(Result.ok([]));
  const { selectTables } = serverLogSql(driver);
  return Result.gen(async function* () {
    const rows = yield* Result.await(
      attempt("the kept rows could not be read", () =>
        driver.all(selectTables, [JSON.stringify(tables)]),
      ),
    );
    return Result.all(rows.map(decodeRow));
  });
}

/** Every kept row of one partition: what an act over the whole of it hides, or brings back. */
export function loadPartition(
  driver: SqlDriver,
  partition: PartitionKey,
): Promise<Result<readonly RowWrite[], StoreFailure | StateCorrupt>> {
  const { selectRowsAfter } = driverDialect(driver).state;
  const page = 1000;
  return Result.gen(async function* () {
    const found: RowWrite[] = [];
    let after: readonly [string, string] = ["", ""];
    for (let read = page; read === page;) {
      const rows = yield* Result.await(
        attempt("the kept rows could not be read", () =>
          driver.all(selectRowsAfter, [...after, page]),
        ),
      );
      read = rows.length;
      const last = rows.at(-1);
      after = [String(last?.[0] ?? ""), String(last?.[1] ?? "")];
      for (const row of yield* Result.all(rows.map(decodeRow)))
        if (row.record.partition === partition) found.push(row);
    }
    return Result.ok(found);
  });
}

const decodeRow = ([table, key, record]: SqlRow): Result<RowWrite, StateCorrupt> => {
  if (!(record instanceof Uint8Array))
    return Result.err(new StateCorrupt({ message: "record is not a blob" }));
  // SAFETY: these columns were written from a TableName and a RowKey by commit()
  const at = { table: String(table) as TableName, key: String(key) as RowKey };
  return unpackRecord(record)
    .mapError((error) => new StateCorrupt({ message: error.message }))
    .map((decoded) => ({ ...at, record: decoded }));
};

/** Every author that has written in each room, as the log records it. */
export function readRoomAuthors(
  driver: SqlDriver,
): Promise<Result<ReadonlyMap<string, ReadonlySet<PeerId>>, StoreFailure>> {
  const { selectAuthors } = serverLogSql(driver);
  return Result.gen(async function* () {
    const rows = yield* Result.await(
      attempt("the rooms' authors could not be read", () =>
        onConnection(driver, () => driver.all(selectAuthors)),
      ),
    );
    const rooms = new Map<string, Set<PeerId>>();
    for (const [room, peer] of rows) {
      const author = yield* parsePeerId(String(peer)).mapError(
        (cause) => new Failure({ message: "a stored author is not a device id", cause }),
      );
      rooms.set(String(room), (rooms.get(String(room)) ?? new Set()).add(author));
    }
    return Result.ok(rooms);
  });
}

/** One room's floors: per author, the highest sequence a trim of that room removed. */
export function readRoomFloors(
  driver: SqlDriver,
  room: string,
): Promise<Result<Coverage, StoreFailure>> {
  const { selectFloors } = serverLogSql(driver);
  return Result.gen(async function* () {
    const rows = yield* Result.await(
      attempt("the room's floors could not be read", () =>
        onConnection(driver, () => driver.all(selectFloors, [room])),
      ),
    );
    const synced = new Map<PeerId, SeqNum>();
    for (const [peer, seq] of rows) {
      const author = yield* parsePeerId(String(peer)).mapError(
        (cause) => new Failure({ message: "a stored author is not a device id", cause }),
      );
      const floor = yield* parseSeqCell(seq);
      if (floor !== undefined) synced.set(author, floor);
    }
    return Result.ok({ synced, local: new Map() });
  });
}

/**
 * The lineage id of a server's one log, minted into the database on the first open and kept
 * there: what every room of that server announces as its epoch. A database restored from an
 * older copy keeps the id it had.
 */
export function readLogEpoch(driver: SqlDriver): Promise<Result<string, StoreFailure>> {
  const sql = serverLogSql(driver);
  return attempt("the log's lineage could not be read", () =>
    onConnection(driver, async () => {
      await driver.run(sql.keepEpoch, [crypto.randomUUID()]);
      return String((await driver.all(sql.selectEpoch))[0]?.[0]);
    }),
  );
}
