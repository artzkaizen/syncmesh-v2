import type {
  Appended,
  Brought,
  Cursors,
  Engine,
  EventStore,
  LogAnswer,
  NotTaken,
  StoredEvent,
  TurnOptions,
} from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { StoreFailure, createHub, createTurns, roomRun, trackCoverage } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { SqlDriver } from "./driver.js";
import type { StandingDocs } from "./room-docs.js";
import type { Listeners, OpenedRoomLog, Outcome, RoomsHub } from "./room-slice.js";
import type { WaitingBudget, WaitingStore } from "./waiting-store.js";

import { createBlankLog } from "./blank-log.js";
import { openCarrierLog } from "./carrier-log.js";
import { roomCounts } from "./room-counts.js";
import { type Arriving, createJudge } from "./room-judge.js";
import { createStanding } from "./room-rows.js";
import { createRoomSlice, sliceRuns } from "./room-slice.js";
import { serverLogSql } from "./server-log-sql.js";
import { eventRoom, readRoomAuthors } from "./server-log.js";
import { attempt, onConnection } from "./sql.js";
import { openWaitingStore } from "./waiting-store.js";

/** What the rooms of one server are answered from: its engine, and the one log that engine keeps. */
export interface ServerRoomsOptions {
  /** The connection the engine's stores are on, with the log in the one-copy layout. */
  readonly driver: SqlDriver;
  /** The engine's own log: the store its `atomic` writes through. */
  readonly events: EventStore;
  readonly engine: Pick<
    Engine,
    | "peerId"
    | "receiveJudged"
    | "coverage"
    | "ahead"
    | "onStored"
    | "read"
    | "row"
    | "deletedAt"
    | "state"
    | "rowPartition"
    | "log"
  >;
  /** The most events of one room stored in one transaction before another room has its turn. Default 64. */
  readonly batch?: number;
  /**
   * The key holder's own key: what the answer to each write and the blank of each refused one
   * are signed with (plan/api-redesign.md, 15.1 parts 4 and 5).
   */
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  /** What one organization may have waiting. Default 10,000 events or 64 MiB. */
  readonly budget?: WaitingBudget;
  /**
   * The partitions a device is in now, as the server holds its access; `undefined` for a device
   * with no access record. A write that has to wait is kept against its organization's budget
   * only when its author, or its bringer, is in its partition.
   */
  readonly access?: (device: PeerId) => readonly PartitionKey[] | undefined;
  /**
   * Every partition a device has had access to, ended or not. Given by a server that signs all
   * the access there is: a write that refers to one of a device that never had any here does not
   * wait for it (D53).
   */
  readonly stood?: (device: PeerId) => readonly PartitionKey[];
  /**
   * The tables whose visibility the server decides row by row: left out of the rows as they
   * stand a room signs for (plan/api-redesign.md, 15.1 part 7).
   */
  readonly withheld?: ReadonlySet<string> | undefined;
  /**
   * The server's documents: a row with a document column is sent as it stands with each
   * document's checkpoint, and a room is trimmed only past the updates a snapshot holds.
   */
  readonly docs?: StandingDocs | undefined;
  /**
   * Whether a room's events are sealed to this server: it serves no rows as they stand for such
   * a room and keeps its whole history, since it folds nothing of a write it cannot read.
   */
  readonly sealed?: ((room: string) => boolean) | undefined;
}

/** The authors with a write waiting in `room`. */
const waitingIn = (
  waiting: ReadonlyMap<PeerId, ReadonlyMap<SeqNum, string>>,
  room: string,
): readonly PeerId[] =>
  [...waiting].flatMap(([author, seqs]) => ([...seqs.values()].includes(room) ? [author] : []));

/**
 * Per author who writes or has a write waiting in one room, how far that author's whole run goes
 * for a reader of that room alone: what the statement over that room's rows stands for.
 */
const runsIn = (
  room: string,
  authors: readonly PeerId[],
  run: (readers: ReadonlySet<string>, author: PeerId) => SeqNum | undefined,
): Cursors => {
  const found = new Map<PeerId, SeqNum>();
  for (const author of authors) {
    const at = run(new Set([room]), author);
    if (at !== undefined) found.set(author, at);
  }
  return found;
};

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
   * that room alone, or of the whole log when no room is named: what the server's own seat in the
   * room says it holds.
   */
  readonly runs: (room: string | undefined) => Cursors;
  /** How many arriving events are waiting for their room's turn. */
  readonly waiting: () => number;
  /** The writes kept unjudged in the database, and what each organization has of them. */
  readonly kept: Pick<WaitingStore, "counts" | "has">;
  /**
   * Judges again the writes that waited for this author's access, the ones stamped ahead of the
   * clock whose time has come, or with neither the ones a build that knows more may read.
   */
  readonly retry: (which: {
    readonly author?: PeerId;
    readonly due?: Temporal.Instant;
  }) => Promise<void>;
  readonly close: () => void;
}

export type { OpenedRoomLog } from "./room-slice.js";

/** What the database says of the rooms as they open. */
const readRooms = ({ driver, budget }: Pick<ServerRoomsOptions, "driver" | "budget">) =>
  Result.gen(async function* () {
    const read = yield* Result.await(readRoomAuthors(driver));
    const [last] = yield* Result.await(
      attempt("the log's position could not be read", () =>
        onConnection(driver, () => driver.all(serverLogSql(driver).lastArrival)),
      ),
    );
    const kept = yield* Result.await(openWaitingStore(driver, budget));
    return Result.ok({
      /** Per room, the authors that have written in it; `""` is the room of events in no partition. */
      authors: new Map([...read].map(([room, set]) => [room, new Set(set)])),
      position: Number(last?.[0] ?? 0),
      kept,
      stamps: yield* Result.await(roomCounts(driver)),
    });
  });

/**
 * Opens the rooms of a server over its one log (plan/api-redesign.md, 15.1). Each room's six
 * store calls are answered from the event table; `append` hands the event to the server's engine,
 * in its room's turn, and answers once the engine has judged it and the database has committed.
 */
export async function openServerRooms(
  options: ServerRoomsOptions,
): Promise<Result<ServerRooms, StoreFailure>> {
  const { driver, events, engine } = options;
  const read = await readRooms(options);
  if (read.isErr()) return Result.err(read.error);
  const { kept, authors, stamps } = read.value;
  let position = read.value.position;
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
      stamps.set(room, (stamps.get(room) ?? 0) + 1);
      committed.note(event);
      for (const listeners of open) {
        listeners.stored.emit([entry, position]);
        // a room that is not sent the event still hears that its author's run moved
        if (listeners.room !== undefined && listeners.room !== room && room !== "")
          if (writesIn(listeners.room, event.peerId)) listeners.run.emit(event.peerId);
      }
    }
  });
  /** A write began to wait in `room`: it no longer holds its author's run back in the others. */
  const waits = (author: PeerId, room: string): void => {
    for (const listeners of open)
      if (listeners.room !== room && writesIn(listeners.room, author)) listeners.run.emit(author);
  };

  const answers = createHub<LogAnswer>();
  const blanks = createBlankLog(driver);
  // a write a stop left listed as waiting though the log took it: it waits for nothing
  const reconciled = await kept.reconcile((id) => events.has(id));
  if (reconciled.isErr()) return Result.err(reconciled.error);
  const carriers = await openCarrierLog(driver);
  if (carriers.isErr()) return Result.err(carriers.error);
  const { judge, answered, failed, owed, interrupted } = createJudge({
    ...options,
    access: options.access ?? (() => undefined),
    waiting: kept,
    blanks,
    carriers: carriers.value,
    answers,
    waits,
    position: () => position,
    requeue,
  });
  // to every open room: an author is told its answer wherever it is seated, and so is the
  // device that carried the write in, which may be a room the write is not in
  const offAnswers = answers.subscribe((answer) => {
    for (const listeners of open) listeners.answers.emit(answer);
  });
  const turns = createTurns<Arriving, Outcome>({
    run: (_lane, items) => judge(items),
    ...(options.batch !== undefined && { most: options.batch }),
  });

  /** Judges writes again on the turns, with whatever else is queued: never inside the turn that found them. */
  function requeue(entries: readonly StoredEvent[]): void {
    for (const entry of entries) void inTurns(eventRoom(entry.event.partition), entry);
  }

  /** One event through its lane's turn; a turn that throws is the log failing. */
  function inTurns(
    lane: string,
    entry: StoredEvent,
    turn?: TurnOptions,
    from?: Brought,
  ): Promise<Outcome> {
    return Result.tryPromise({
      try: () => turns.take(lane, { entry, from }, turn),
      catch: (cause) => new StoreFailure({ message: "the server's log failed", cause }),
    }).then((stored) => stored.andThen((outcome) => outcome));
  }

  const run = (readers: ReadonlySet<string> | undefined, author: PeerId): SeqNum | undefined => {
    const elsewhere = kept.rooms().get(author);
    return roomRun({
      cursor: committed.current().synced.get(author),
      held: committed.ahead().get(author) ?? [],
      // waiting in a room this reader does not hold: it will never be sent it from here
      passes: (seq) => {
        const room = elsewhere?.get(seq);
        return room !== undefined && readers !== undefined && !readers.has(room);
      },
    });
  };

  const retry: ServerRooms["retry"] = async ({ author, due }) => {
    // the strays kept past their time go as the clock is read, each answered "send again later"
    if (due !== undefined) await kept.expire(due);
    const waiting =
      author !== undefined
        ? await kept.forAuthor(author)
        : due !== undefined
          ? await kept.due(due)
          : await kept.unread();
    for (const entry of waiting.unwrapOr([]))
      await inTurns(eventRoom(entry.event.partition), entry);
  };

  const roomRuns = (room: string): Cursors =>
    runsIn(room, [...(authors.get(room) ?? []), ...waitingIn(kept.rooms(), room)], run);

  const hub: RoomsHub = {
    driver,
    events,
    engine,
    authors,
    run,
    answered,
    owed,
    carriers: carriers.value,
    blanks,
    withheld: options.withheld,
    standing: createStanding({
      driver,
      holder: options.holder,
      now: options.now,
      runs: roomRuns,
      stamp: (room) => stamps.get(room) ?? 0,
      withheld: options.withheld,
      docs: options.docs,
      sealed: options.sealed,
    }),
    position: () => position,
    count: (rooms) => rooms.reduce((sum, room) => sum + (stamps.get(room) ?? 0), 0),
    inTurns,
    failed,
    hear: (listeners) => {
      open.add(listeners);
      return () => void open.delete(listeners);
    },
  };

  const resumed = await interrupted();
  if (resumed.isErr()) return Result.err(resumed.error);
  requeue(resumed.value);
  return Result.ok({
    open: (room) => createRoomSlice(hub, room),
    take: (lane, entry, turn) => inTurns(lane, entry, turn),
    runs: (room) => sliceRuns(hub, room),
    waiting: turns.waiting,
    kept: kept,
    retry,
    close: () => {
      offStored();
      offAnswers();
      open.clear();
    },
  });
}
