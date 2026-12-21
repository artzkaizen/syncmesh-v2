import type {
  Appended,
  Cursors,
  Engine,
  EventStore,
  StoredEvent,
  TurnOptions,
} from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { NotTaken, StoreFailure, createTurns, roomRun, trackCoverage } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { SqlDriver } from "./driver.js";
import type { Listeners, OpenedRoomLog, Outcome, RoomsHub, parkedRooms } from "./room-slice.js";

import { createRoomSlice, sliceRuns } from "./room-slice.js";
import { serverLogSql } from "./server-log-sql.js";
import { eventRoom, readRoomAuthors } from "./server-log.js";
import { attempt, onConnection } from "./sql.js";

/** What the rooms of one server are answered from: its engine, and the one log that engine keeps. */
export interface ServerRoomsOptions {
  /** The connection the engine's stores are on, with the log in the one-copy layout. */
  readonly driver: SqlDriver;
  /** The engine's own log: the store its `atomic` writes through. */
  readonly events: EventStore;
  readonly engine: Pick<
    Engine,
    "peerId" | "receiveJudged" | "coverage" | "ahead" | "quarantine" | "onStored" | "onQuarantine"
  >;
  /** The most events of one room stored in one transaction before another room has its turn. Default 64. */
  readonly batch?: number;
}

/** The logs of a server's rooms, each a slice of the server's one log. */
export interface ServerRooms {
  /**
   * The log of one room: the events of that top-level partition and of none. `undefined` is the
   * whole log, for a server that serves one room.
   */
  readonly open: (room: string | undefined) => OpenedRoomLog;
  /**
   * Stores events through the same turns the rooms' appends take, as bulk work: taken only when
   * no room has an event waiting (plan/api-redesign.md, 15.1 part 9).
   */
  readonly take: (
    lane: string,
    entry: StoredEvent,
    options?: TurnOptions,
  ) => Promise<Result<Appended, StoreFailure | NotTaken>>;
  /**
   * Per author who has written in one room, how far that author's whole run goes for a reader of
   * that room alone: what the server's own seat in the room says it holds.
   */
  readonly runs: (room: string) => Cursors;
  /** How many arriving events are waiting for their room's turn. */
  readonly waiting: () => number;
  readonly close: () => void;
}

export type { OpenedRoomLog } from "./room-slice.js";

/**
 * Opens the rooms of a server over its one log (plan/api-redesign.md, 15.1). Each room's six
 * store calls are answered from the event table; `append` hands the event to the server's engine,
 * in its room's turn, and answers once the engine has judged it and the database has committed.
 */
export async function openServerRooms(
  options: ServerRoomsOptions,
): Promise<Result<ServerRooms, StoreFailure>> {
  const { driver, events, engine } = options;
  const sql = serverLogSql(driver);
  const read = await readRoomAuthors(driver);
  if (read.isErr()) return Result.err(read.error);
  const first = await attempt("the log's position could not be read", () =>
    onConnection(driver, () => driver.all(sql.lastArrival)),
  );
  if (first.isErr()) return Result.err(first.error);
  /** Per room, the authors that have written in it; `""` is the room of events in no partition. */
  const authors = new Map([...read.value].map(([room, set]) => [room, new Set(set)]));
  let position = Number(first.value[0]?.[0] ?? 0);
  const open = new Set<Listeners>();
  /**
   * What the log holds, as of the last transaction that committed: the engine's own coverage
   * counts an event from the moment it is folded, which is before its transaction commits.
   */
  const committed = trackCoverage(engine.coverage());
  for (const [peerId, seqs] of engine.ahead())
    for (const seqNum of seqs) committed.note({ peerId, seqNum });

  const writesIn = (room: string | undefined, author: PeerId): boolean =>
    room === undefined || authors.get(room)?.has(author) === true;

  const offStored = engine.onStored((entries) => {
    for (const entry of entries) {
      const { event } = entry;
      const room = eventRoom(event.partition);
      authors.set(room, (authors.get(room) ?? new Set()).add(event.peerId));
      position += 1;
      committed.note(event);
      for (const listeners of open) {
        listeners.stored.emit(entry);
        // a room that is not sent the event still hears that its author's run moved
        if (listeners.room !== undefined && listeners.room !== room && room !== "")
          if (writesIn(listeners.room, event.peerId)) listeners.run.emit(event.peerId);
      }
    }
  });
  // an event set aside in one room no longer holds its author's run back in the others
  const offParked = engine.onQuarantine(({ event }) => {
    const room = eventRoom(event.partition);
    for (const listeners of open)
      if (listeners.room !== room && writesIn(listeners.room, event.peerId))
        listeners.run.emit(event.peerId);
  });

  /** One batch of one room's arriving events: judged, stored and folded in one transaction. */
  const store = async (entries: readonly StoredEvent[]): Promise<readonly Outcome[]> => {
    const taken = await engine.receiveJudged(entries);
    if (taken.isErr()) {
      if (entries.length === 1) return [Result.err(taken.error)];
      // one event the database will not take must not fail the events queued beside it
      const each: Outcome[] = [];
      for (const entry of entries) each.push(...(await store([entry])));
      return each;
    }
    const stored = new Set(taken.value.stored);
    const refused = new Map(taken.value.refused.map(({ event, reason }) => [event.id, reason]));
    return entries.map(({ event }): Outcome => {
      if (stored.has(event.id)) return Result.ok("stored");
      const verdict = refused.get(event.id);
      if (verdict === undefined) return Result.ok("held");
      return Result.err(
        new NotTaken({
          id: event.id,
          verdict,
          message: `the server did not take this write: ${verdict.message}`,
        }),
      );
    });
  };
  const turns = createTurns<StoredEvent, Outcome>({
    run: (_lane, entries) => store(entries),
    ...(options.batch !== undefined && { most: options.batch }),
  });

  /** One event through its lane's turn; a turn that throws is the log failing. */
  const inTurns = (lane: string, entry: StoredEvent, turn?: TurnOptions): Promise<Outcome> =>
    Result.tryPromise({
      try: () => turns.take(lane, entry, turn),
      catch: (cause) => new StoreFailure({ message: "the server's log failed", cause }),
    }).then((taken) => taken.andThen((outcome) => outcome));

  const run = (
    readers: ReadonlySet<string> | undefined,
    parked: ReturnType<typeof parkedRooms>,
    author: PeerId,
  ): SeqNum | undefined => {
    const elsewhere = parked.get(author);
    return roomRun({
      cursor: committed.current().synced.get(author),
      held: committed.ahead().get(author) ?? [],
      // set aside in a room this reader does not hold: it will never be sent it from here
      passes: (seq) => {
        const room = elsewhere?.get(seq);
        return room !== undefined && readers !== undefined && !readers.has(room);
      },
    });
  };

  const hub: RoomsHub = {
    driver,
    events,
    engine,
    authors,
    run,
    position: () => position,
    inTurns,
    hear: (listeners) => {
      open.add(listeners);
      return () => void open.delete(listeners);
    },
  };

  return Result.ok({
    open: (room) => createRoomSlice(hub, room),
    take: inTurns,
    runs: (room) => sliceRuns(hub, room),
    waiting: turns.waiting,
    close: () => {
      offStored();
      offParked();
      open.clear();
    },
  });
}
