import type {
  Appended,
  Cursors,
  Engine,
  EventStore,
  Hub,
  NotTaken,
  RoomEventLog,
  StoreFailure,
  StoredEvent,
  TurnOptions,
} from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum } from "@syncmesh/kernel";

import { createHub } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { SqlDriver } from "./driver.js";

import { decodeStoredEvent } from "./event-store.js";
import { trimRoom } from "./room-trim.js";
import { serverLogSql } from "./server-log-sql.js";
import { eventRoom, readRoomFloors } from "./server-log.js";
import { attempt, onConnection } from "./sql.js";

/** What an `append` through a server's rooms answers. */
export type Outcome = Result<Appended, StoreFailure | NotTaken>;

/** What one open room hears from the server's log. */
export interface Listeners {
  readonly room: string | undefined;
  readonly stored: Hub<StoredEvent>;
  readonly run: Hub<PeerId>;
}

/** One room's log, and the way to stop it hearing the server's. */
export interface OpenedRoomLog extends RoomEventLog {
  readonly release: () => void;
}

type RoomsEngine = Pick<Engine, "peerId" | "quarantine">;

/** What every room of one server shares: the log, who wrote where, and the turns appends take. */
export interface RoomsHub {
  readonly driver: SqlDriver;
  readonly events: EventStore;
  readonly engine: RoomsEngine;
  /** Per room, the authors that have written in it; `""` is the room of events in no partition. */
  readonly authors: ReadonlyMap<string, ReadonlySet<PeerId>>;
  /** How far one author's run goes for a reader of these rooms; every room when `undefined`. */
  readonly run: (
    readers: ReadonlySet<string> | undefined,
    parked: ReturnType<typeof parkedRooms>,
    author: PeerId,
  ) => SeqNum | undefined;
  readonly position: () => number;
  /** One event through its lane's turn. */
  readonly inTurns: (lane: string, entry: StoredEvent, turn?: TurnOptions) => Promise<Outcome>;
  /** Starts a room hearing the log; answers the way to stop. */
  readonly hear: (listeners: Listeners) => () => void;
}

/** The parked events of each author, each under the room it is in. */
export const parkedRooms = (engine: Pick<Engine, "quarantine">) => {
  const rooms = new Map<PeerId, Map<SeqNum, string>>();
  for (const { entry } of engine.quarantine()) {
    const { peerId, seqNum, partition } = entry.event;
    rooms.set(peerId, (rooms.get(peerId) ?? new Map()).set(seqNum, eventRoom(partition)));
  }
  return rooms;
};

/** The rooms a reader of `room` with these partitions is sent events of; `undefined` is every room. */
const readerRooms = (room: string | undefined, partitions: readonly PartitionKey[] | undefined) =>
  room === undefined ? undefined : new Set(["", room, ...(partitions ?? []).map(eventRoom)]);

/**
 * Per author who has written where a reader of `room` may read, how far that author's whole run
 * goes for the reader (`SharedLog.runs`).
 */
export function sliceRuns(
  hub: Pick<RoomsHub, "authors" | "engine" | "run">,
  room: string | undefined,
  partitions?: readonly PartitionKey[],
): Cursors {
  const reading = readerRooms(room, partitions);
  const parked = parkedRooms(hub.engine);
  const found = new Map<PeerId, SeqNum>();
  const named =
    reading === undefined ? [...hub.authors.values()] : [...reading].map((r) => hub.authors.get(r));
  for (const set of named)
    for (const author of set ?? []) {
      if (found.has(author)) continue;
      const at = hub.run(reading, parked, author);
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
  const listeners = { room, stored: createHub<StoredEvent>(), run: createHub<PeerId>() };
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
    append: (entry) => hub.inTurns(room ?? "", entry),
    allSince: (cursors, _scope, partitions) => inTurn(() => slice(cursors, partitions)),
    compactBelow: (ceiling, scope, olderThan) =>
      room === undefined
        ? events.compactBelow(ceiling, scope, olderThan)
        : trimRoom(driver, room, ceiling, olderThan),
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
      run: (author, partitions) => hub.run(readers(partitions), parkedRooms(engine), author),
      position: hub.position,
      onStored: listeners.stored.subscribe,
      onRun: listeners.run.subscribe,
    },
    release,
  };
}
