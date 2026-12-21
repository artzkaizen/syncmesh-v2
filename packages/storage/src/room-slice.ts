import type {
  Appended,
  Brought,
  Cursors,
  Engine,
  EventStore,
  Hub,
  LogAnswer,
  NotTaken,
  RoomEventLog,
  StoreFailure,
  StoredEvent,
  TurnOptions,
} from "@syncmesh/engine";
import type { PartitionKey, PeerId, RowKey, SeqNum, SyncEvent, TableName } from "@syncmesh/kernel";

import { createHub } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { encodeSnapshotRows } from "@syncmesh/wire";

import type { BlankLog } from "./blank-log.js";
import type { CarrierLog } from "./carrier-log.js";
import type { SqlDriver } from "./driver.js";
import type { createStanding } from "./room-rows.js";

import { decodeStoredEvent } from "./event-store.js";
import { trimRoom } from "./room-trim.js";
import { serverLogSql } from "./server-log-sql.js";
import { eventRoom, loadRows, readRoomFloors } from "./server-log.js";
import { attempt, onConnection } from "./sql.js";

/** What an `append` through a server's rooms answers. */
export type Outcome = Result<Appended, StoreFailure | NotTaken>;

/** What one open room hears from the server's log. */
export interface Listeners {
  readonly room: string | undefined;
  /** Each entry the log stored, with the log's position once it held it. */
  readonly stored: Hub<readonly [StoredEvent, number]>;
  readonly run: Hub<PeerId>;
  readonly answers: Hub<LogAnswer>;
}

/** One room's log, and the way to stop it hearing the server's. */
export interface OpenedRoomLog extends RoomEventLog {
  readonly release: () => void;
}

type RoomsEngine = Pick<Engine, "peerId">;

/** What every room of one server shares: the log, who wrote where, and the turns appends take. */
export interface RoomsHub {
  readonly driver: SqlDriver;
  readonly events: EventStore;
  readonly engine: RoomsEngine;
  /** Per room, the authors that have written in it; `""` is the room of events in no partition. */
  readonly authors: ReadonlyMap<string, ReadonlySet<PeerId>>;
  /** How far one author's run goes for a reader of these rooms; every room when `undefined`. */
  readonly run: (readers: ReadonlySet<string> | undefined, author: PeerId) => SeqNum | undefined;
  /** Rooms' rows as they stand and the statement over each (`SharedLog.standingRows`). */
  readonly standing: ReturnType<typeof createStanding>;
  /** The answer to a write the log judged before (`SharedLog.answered`). */
  readonly answered: (entry: StoredEvent) => Promise<LogAnswer | undefined>;
  /** The answers a seat is owed for the writes it brought for other authors. */
  readonly owed: (carrier: PeerId) => Promise<readonly LogAnswer[]>;
  readonly carriers: Pick<CarrierLog, "told" | "trim">;
  readonly blanks: Pick<BlankLog, "trim" | "since">;
  /** The tables whose visibility the server decides row by row: never sent with a blank. */
  readonly withheld?: ReadonlySet<string> | undefined;
  readonly position: () => number;
  readonly count: (rooms: readonly string[]) => number;
  /** One event through its lane's turn, charged to the seat that brought it while it waits. */
  readonly inTurns: (
    lane: string,
    entry: StoredEvent,
    turn?: TurnOptions,
    from?: Brought,
  ) => Promise<Outcome>;
  /** Answers `later` to a write the server failed on for a reason of its own, and logs the cause. */
  readonly failed: (entry: StoredEvent, failure: StoreFailure) => Outcome;
  /** Starts a room hearing the log; answers the way to stop. */
  readonly hear: (listeners: Listeners) => () => void;
}

/** The rooms a reader of `room` with these partitions is sent events of; `undefined` is every room. */
const readerRooms = <R extends string | undefined>(
  room: R,
  partitions: readonly PartitionKey[] | undefined,
) =>
  // SAFETY: a set for a named room, and none for the whole log: the two shapes `R` tells apart
  (room === undefined
    ? undefined
    : new Set(["", room, ...(partitions ?? []).map(eventRoom)])) as R extends string
    ? Set<string>
    : undefined;

/**
 * Per author who has written where a reader of `room` may read, how far that author's whole run
 * goes for the reader (`SharedLog.runs`).
 */
export function sliceRuns(
  hub: Pick<RoomsHub, "authors" | "run">,
  room: string | undefined,
  partitions?: readonly PartitionKey[],
): Cursors {
  const reading = readerRooms(room, partitions);
  const found = new Map<PeerId, SeqNum>();
  const named =
    reading === undefined ? [...hub.authors.values()] : [...reading].map((r) => hub.authors.get(r));
  for (const set of named)
    for (const author of set ?? []) {
      if (found.has(author)) continue;
      const at = hub.run(reading, author);
      if (at !== undefined) found.set(author, at);
    }
  return found;
}

/**
 * One room's log as a slice of its server's: the six calls a room makes, answered from the event
 * table, and what the room is told of the log beside them. `undefined` is the whole log.
 */
export function createRoomSlice(hub: RoomsHub, room: string | undefined): OpenedRoomLog {
  const { driver, events, engine } = hub;
  const sql = serverLogSql(driver);
  const listeners = {
    room,
    stored: createHub<readonly [StoredEvent, number]>(),
    run: createHub<PeerId>(),
    answers: createHub<LogAnswer>(),
  };
  /**
   * The rows a blank names as the server keeps them now, as one page; `undefined` when it keeps
   * none it may send: a record in another partition than the blank's, or of a withheld table,
   * is never read out by a key its author merely named.
   */
  const standing = async (blank: Pick<SyncEvent, "partition" | "blank">) => {
    const keys = new Map<TableName, Set<RowKey>>();
    for (const [table, key] of blank.blank?.touched ?? [])
      if (hub.withheld?.has(table) !== true)
        keys.set(table, (keys.get(table) ?? new Set()).add(key));
    const held = await inTurn(() => loadRows(driver, keys));
    return held.map((rows) => {
      const own = rows.filter(({ record }) => record.partition === blank.partition);
      return own.length === 0 ? undefined : encodeSnapshotRows(own);
    });
  };
  const release = hub.hear(listeners);
  const readers = (partitions: readonly PartitionKey[] | undefined) =>
    readerRooms(room, partitions);
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => onConnection(driver, fn);
  const slice = (cursors: Cursors, partitions: readonly PartitionKey[] | undefined) =>
    room === undefined
      ? events.allSince(cursors, "synced")
      : // SAFETY: a room's name is the key of the partition it serves
        events.allSince(cursors, "synced", [room as PartitionKey, ...(partitions ?? [])]);
  const runs = (partitions?: readonly PartitionKey[]) => sliceRuns(hub, room, partitions);
  /** The room's own events and the ones in no partition, each by stamp. */
  const own = (named: string) =>
    attempt("the room's events could not be read", async () => [
      ...(await driver.all(sql.selectRoom, [named])),
      ...(await driver.all(sql.selectRoom, [""])),
    ]).then((rows) => rows.andThen((found) => Result.all(found.map(decodeStoredEvent))));
  return {
    all: () => inTurn(() => (room === undefined ? events.all() : own(room))),
    compactedBelow: () =>
      room === undefined ? events.compactedBelow() : readRoomFloors(driver, room),
    has: (id) => inTurn(() => events.has(id)),
    append: async (entry, from) => {
      const outcome = await hub.inTurns(room ?? "", entry, undefined, from);
      // a write a socket brought is answered, never failed: a socket refused for the server's
      // own failure redials at once and sends the same write again
      return outcome.isErr() && outcome.error._tag === "StoreFailure"
        ? hub.failed(entry, outcome.error)
        : outcome;
    },
    allSince: (cursors, _scope, partitions) => inTurn(() => slice(cursors, partitions)),
    compactBelow: async (ceiling, scope, olderThan) => {
      if (room === undefined) return events.compactBelow(ceiling, scope, olderThan);
      // a document update no snapshot holds keeps its event: the ceiling stops below it
      const reach = await hub.standing.trimmable(room, ceiling, olderThan);
      if (reach.isErr()) return Result.err(reach.error);
      if (reach.value === undefined) return Result.ok(0);
      const trimmed = await trimRoom(driver, room, reach.value, olderThan);
      // a blank goes with the history it stood in (plan/api-redesign.md, 15.0 part 3), and so
      // does the word of who carried a write that is no longer there to answer for
      if (trimmed.isOk()) await hub.blanks.trim(room);
      if (trimmed.isOk()) await hub.carriers.trim(room);
      return trimmed;
    },
    shared: {
      holder: engine.peerId,
      room,
      runs,
      // the runs are read before the events, in the connection's turn: no transaction is open
      // then, so every event a run counts is one the read that follows sees
      scan: (cursors, partitions) =>
        inTurn(async () => {
          const claimed = runs(partitions);
          return (await slice(cursors, partitions)).map((entries) => ({ entries, runs: claimed }));
        }),
      // an author who has written nowhere this reader may read is nobody to it: no run is said
      // of them, so a device of one organization is never named a device of another (15.1 T3)
      run: (author, partitions) => {
        const reading = readers(partitions);
        const writes =
          reading === undefined ||
          [...reading].some((named) => hub.authors.get(named)?.has(author) === true);
        return writes ? hub.run(reading, author) : undefined;
      },
      partitionRun: (author, partition) => hub.run(new Set(["", eventRoom(partition)]), author),
      position: hub.position,
      count: hub.count,
      onStored: (listener) => listeners.stored.subscribe(([entry, at]) => listener(entry, at)),
      onRun: listeners.run.subscribe,
      onAnswer: listeners.answers.subscribe,
      answered: hub.answered,
      owed: hub.owed,
      told: (author, seq, through) => void hub.carriers.told(author, seq, through),
      standing,
      // the blank log takes the connection's turn itself
      blanksSince: async (at, cursors, partitions) => {
        const reading = readers(partitions);
        const found = await hub.blanks.since(at, reading === undefined ? [] : [...reading]);
        // one above the reader's position reaches it with the events it is paged
        return found.map((blanks) =>
          blanks.filter(({ event }) => event.seqNum <= (cursors.get(event.peerId) ?? 0)),
        );
      },
      ...(room !== undefined && {
        standingRows: (partitions) =>
          hub.standing.read([...readerRooms(room, partitions)], () => runs(partitions)),
      }),
    },
    release,
  };
}
