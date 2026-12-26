import type { EventStore, StateCorrupt, StoredEvent } from "@syncmesh/engine";
import type { Hlc, PeerId } from "@syncmesh/kernel";

import { DEFAULT_RECENT, StoreFailure } from "@syncmesh/engine";
import { eventId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { decodeEventCore, encodeEventCore } from "@syncmesh/wire";

import type { SqlDriver, SqlRow, SqlValue } from "./driver.js";
import type { Positioned } from "./holes.js";
import type { LogReader } from "./whole-read.js";

import { driverDialect } from "./dialect.js";
import { evictEvents } from "./evict.js";
import { createFloorReads } from "./floor-reads.js";
import { createHolding, parsePlaced } from "./held-events.js";
import { insertRows } from "./many-rows.js";
import { placedSince } from "./placed-reads.js";
import { insertPlaced } from "./server-log.js";
import { attempt, failure, headerRow, hlcRow, inTransaction } from "./sql.js";
import { parseCoverage, parseSeqCell } from "./sql.js";
import { readWhole } from "./whole-read.js";

/**
 * The `core` column holds the bytes the author's signature covers, not a re-encode of what this
 * build could read: `decodeEventCore` ignores map keys it has no name for, and re-encoding a
 * newer peer's event on the way back out would send bytes its signature does not cover.
 *
 * An event this device authored arrives here with no core — nothing has signed it yet — and is
 * encoded to fill the NOT NULL column. Those bytes are never forwarded: `encodeEnvelope` re-signs an
 * own event through `signEvent`, which encodes and signs in the same step.
 */
const params = ({ event, core, sig }: StoredEvent): readonly SqlValue[] => [
  event.peerId,
  event.seqNum,
  event.local === true ? 1 : 0,
  event.hlc[0].epochMilliseconds,
  event.hlc[1],
  event.partition ?? null,
  core ?? encodeEventCore(event),
  sig ?? null,
];

/**
 * One `(core, local, sig)` row back to the entry that was stored; the local flag rebuilds the id
 * the core does not carry. Shared with the `localStorage` log, so the two stores can never
 * disagree about what a stored event is.
 *
 * The core comes back as the entry's `core`, which is what a relay forwards. Rows written before
 * the log kept arrival bytes hold a re-encode under that column, so such a row relays exactly as
 * it did before this change — including refusal at the far side for an event that arrived with a
 * field this build's decoder dropped.
 *
 * Nothing repairs such a row in place, and it would be wrong to claim otherwise: the insert is
 * idempotent by `(peer, seq, local)` and a re-arrival is dropped by `admit`'s `store.has` before
 * the store ever sees it, so the column keeps what it has for the life of the database. The event
 * itself stays reachable — a peer can still get it from its author — but not through this row and
 * not through this device. Only compaction removes it.
 */
export function decodeStoredEvent(row: SqlRow): Result<StoredEvent, StoreFailure> {
  const [core, local, sig] = row;
  if (!(core instanceof Uint8Array)) {
    return Result.err(new StoreFailure({ message: "event core is not a blob" }));
  }
  return decodeEventCore(core)
    .mapError(failure("stored event does not decode"))
    .map((decoded) => {
      const event =
        local === 1
          ? { ...decoded, id: eventId(decoded.peerId, decoded.seqNum, true), local: true as const }
          : decoded;
      return { event, core, sig: sig instanceof Uint8Array ? sig : undefined };
    });
}

const decodeRows = (rows: readonly SqlRow[]) => Result.all(rows.map(decodeStoredEvent));

/**
 * The stamp a page starts below, as the statement binds it.
 *
 * No cursor is a cursor above every stored stamp rather than a second statement without the
 * predicate: the log stores milliseconds since the epoch, nothing in it is at the end of safe
 * integers, and one statement that always binds three values is one statement to keep right.
 */
const stampBound = (before: Hlc | undefined): readonly SqlValue[] =>
  before === undefined ? [Number.MAX_SAFE_INTEGER, 0] : [before[0].epochMilliseconds, before[1]];

/**
 * Takes the dialect's per-author lock (`GapSql.lock`) for every author in `entries`, in one order,
 * before any head is read: two batches naming the same authors queue rather than deadlock.
 */
const hold = async (
  driver: SqlDriver,
  lock: string | undefined,
  entries: readonly StoredEvent[],
) => {
  if (lock === undefined) return;
  const authors = new Map<string, readonly [string, number]>();
  for (const { event } of entries) {
    const local = event.local === true ? 1 : 0;
    authors.set(`${local}:${event.peerId}`, [event.peerId, local]);
  }
  for (const key of [...authors.keys()].sort()) {
    const author = authors.get(key);
    if (author !== undefined) await driver.run(lock, author);
  }
};

/**
 * Opens the event log in the database behind `driver`, creating or migrating its tables in the
 * driver's dialect — `events` on a device's SQLite, `_syncmesh_events` in an app's Postgres.
 *
 * @example
 * const store = (await sqlEventStore(bunSqlDriver("app.db"))).unwrap();
 */
export interface SqlEventStoreOptions {
  /**
   * The caller holds the transaction: the store runs its statements as they come and never opens
   * one of its own. What `openStores(...).atomic` builds, so the log and the state commit together.
   */
  readonly nested?: boolean;
  /**
   * Keeps the log in the one-copy layout (`installServerLog`): each event is written with its
   * room and arrival number, and a read above cursors walks the authors of the rooms asked for
   * in place of the whole table. What a server's log is opened with.
   */
  readonly placed?: boolean;
}

const asStoreFailure = (e: StoreFailure | StateCorrupt): StoreFailure =>
  e._tag === "StateCorrupt" ? new StoreFailure({ message: e.message }) : e;

export function sqlEventStore(
  driver: SqlDriver,
  options: SqlEventStoreOptions = {},
): Promise<Result<EventStore, StoreFailure>> {
  const { events: SQL, gaps: GAPS, migrate } = driverDialect(driver);
  const transaction = <T>(fn: () => Promise<T>): Promise<T> =>
    options.nested === true ? fn() : inTransaction(driver, fn);
  const query = (message: string, sql: string, values: readonly SqlValue[] = []) =>
    attempt(message, () => driver.all(sql, values));

  /**
   * Takes `seq` out of the recorded gap that holds it: an event that arrives late fills its hole,
   * and a later tear of that event is then damage like any other.
   */
  const fill = async (peer: string, local: number, seq: number) => {
    const [gap] = await driver.all(GAPS.selectAt, [peer, local, seq]);
    if (gap === undefined) return;
    const [from, to] = [Number(gap[0]), Number(gap[1])];
    if (to < seq) return;
    await driver.run(GAPS.delete, [peer, local, from]);
    if (from < seq) await driver.run(GAPS.insert, [peer, local, from, seq - 1]);
    if (seq < to) await driver.run(GAPS.insert, [peer, local, seq + 1, to]);
  };

  /**
   * Keeps the gap table true for one entry (D39): one landing above its author's highest sequence
   * plus one records the run between as a gap, one below it fills the gap that held it. `heads`
   * carries each author's head through the batch: the database is asked once per author.
   */
  const placeInRun = async (entry: StoredEvent, heads: Map<string, number>) => {
    const { peerId, seqNum } = entry.event;
    const local = entry.event.local === true ? 1 : 0;
    const key = `${local}:${peerId}`;
    const head =
      heads.get(key) ?? Number((await driver.all(SQL.selectLastSeq, [peerId, local]))[0]?.[0] ?? 0);
    if (seqNum > head + 1) await driver.run(GAPS.insert, [peerId, local, head + 1, seqNum - 1]);
    else if (seqNum < head) await fill(peerId, local, seqNum);
    heads.set(key, Math.max(head, seqNum));
  };

  const holding = createHolding(driver, SQL.selectHeld);
  const reader = {
    driver,
    nested: options.nested === true,
    gaps: GAPS,
    floors: () => store.compactedBelow(),
  } satisfies LogReader;
  const whole = <E extends Positioned>(
    select: () => Promise<Result<readonly E[], StoreFailure>>,
    start: (peer: PeerId) => number,
  ) => readWhole(reader, select, start);

  const appendAll = async (entries: readonly StoredEvent[]) => {
    await hold(driver, GAPS.lock, entries);
    const heads = new Map<string, number>();
    for (const entry of entries) await placeInRun(entry, heads);
    if (options.placed === true) await insertPlaced(driver, entries);
    else await insertRows(driver, SQL.insert, entries.map(params));
  };

  const store: EventStore = {
    append: (entry) => attempt("append failed", () => transaction(() => appendAll([entry]))),
    appendBatch: (entries) =>
      attempt("appendBatch failed", () => transaction(() => appendAll(entries))),
    has: (id) => holding([id]).then((held) => held.map((ids) => ids.has(id))),
    holding,
    stamped: (stamps) =>
      Result.gen(async function* () {
        const named = stamps.map(({ hlc: [at, logical], peer }) => ({
          peer,
          ms: at.epochMilliseconds,
          logical,
        }));
        const rows = yield* Result.await(
          query("stamped failed", SQL.selectStamped, [JSON.stringify(named)]),
        );
        return decodeRows(rows);
      }),
    all: () =>
      whole(
        () => query("all failed", SQL.selectAll).then((rows) => rows.andThen(decodeRows)),
        () => 0,
      ),
    recent: (options) =>
      Result.gen(async function* () {
        const bind = [...stampBound(options.before), options.limit ?? DEFAULT_RECENT];
        const rows = yield* Result.await(query("recent failed", SQL.selectRecent, bind));
        return Result.all(rows.map(headerRow));
      }),
    stranded: (mine) =>
      Result.gen(async function* () {
        const rows = yield* Result.await(query("stranded failed", SQL.selectStranded, [mine]));
        return decodeRows(rows);
      }),
    allSince: (cursors, scope = "synced", partitions) => {
      if (options.placed === true)
        return placedSince(driver, { whole, decode: decodeRows }, cursors, scope, partitions);
      const bind = [scope === "local" ? 1 : 0, JSON.stringify(Object.fromEntries(cursors))];
      const read = () => query("allSince failed", SQL.selectSince, bind);
      const start = (peer: PeerId) => cursors.get(peer) ?? 0;
      if (partitions === undefined)
        return whole(() => read().then((rows) => rows.andThen(decodeRows)), start);
      // the whole run is checked for holes, and only the events in `partitions` are decoded
      const wanted = new Set<string>(partitions);
      return whole(() => read().then((rows) => rows.andThen(parsePlaced)), start).then((held) =>
        held.andThen((placed) =>
          decodeRows(
            placed.flatMap(({ partition, row }) =>
              partition === null || wanted.has(partition) ? [row] : [],
            ),
          ),
        ),
      );
    },
    after: (...run) =>
      whole(
        () => query("after failed", SQL.selectAfter, run).then((rows) => rows.andThen(decodeRows)),
        () => run[1],
      ),
    lastSeq: (peer, scope) =>
      Result.gen(async function* () {
        const local = scope === "local" ? 1 : 0;
        const rows = yield* Result.await(query("lastSeq failed", SQL.selectLastSeq, [peer, local]));
        return parseSeqCell(rows[0]?.[0]);
      }),
    compactBelow: (floor, scope, olderThan) =>
      attempt("compactBelow failed", () =>
        transaction(async () => {
          const local = scope === "local" ? 1 : 0;
          const bind = [
            local,
            olderThan.epochMilliseconds,
            JSON.stringify(Object.fromEntries(floor)),
          ];
          const groups = await driver.all(SQL.selectCompactable, bind);
          let removed = 0;
          for (const [peer, max, count] of groups) {
            const [stamp] = await driver.all(SQL.selectCompactableStamp, [...bind, peer ?? null]);
            const [ms, logical] = stamp ?? [null, null];
            await driver.run(SQL.upsertFloor, [
              peer ?? null,
              local,
              max ?? null,
              ms ?? null,
              logical ?? null,
            ]);
            removed += Number(count);
          }
          if (removed > 0) await driver.run(SQL.deleteCompactable, bind);
          return removed;
        }),
      ),
    compactedBelow: () =>
      query("compactedBelow failed", SQL.selectFloors).then((rows) =>
        rows.andThen(parseCoverage).mapError(asStoreFailure),
      ),
    ...createFloorReads(driver, transaction, () => store.compactedBelow()),
    maxHlc: () =>
      query("maxHlc failed", SQL.selectMaxHlc).then((rows) => rows.andThen((r) => hlcRow(r[0]))),
    evict: (ids) => evictEvents(driver, { events: SQL, gaps: GAPS }, transaction, ids),
  };

  if (options.nested === true) return Promise.resolve(Result.ok(store)); // the owner migrated
  return attempt("open failed", () => migrate(driver)).then((opened) => opened.map(() => store));
}

/** `sqlEventStore` under its SQLite-era name; the store speaks whatever dialect the driver has. */
export const sqliteEventStore = sqlEventStore;
