import type { EventId, PartitionKey, PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";

import { TaggedError } from "@syncmesh/result";

import type { ValidationError } from "./errors.js";
import type { Unsubscribe } from "./listeners.js";
import type { EventStore, StoreFailure, StoredEvent } from "./store.js";
import type { Cursors } from "./sync.js";

/**
 * The holder of a room's log judged an event and did not store it: its engine refused it, or is
 * waiting on something before it can say. The room neither acknowledges nor forwards it.
 */
export class NotTaken extends TaggedError("NotTaken")<{
  id: EventId;
  /** The verdict the holder's engine reached, where it gave one. */
  verdict?: ValidationError;
  message: string;
}> {}

/**
 * What an `append` to a {@link RoomEventLog} answers: `"stored"` for an event the log took now,
 * `"held"` for one it already had. A plain event store answers nothing, which reads as stored.
 */
export type Appended = "stored" | "held" | void;

/**
 * The six calls a relay room makes of its log. A plain {@link EventStore} is one: a log the room
 * keeps for itself. A {@link RoomEventLog.shared} one is a slice of a log somebody else keeps, a
 * server's engine, where `append` hands the event to that engine and answers once it has judged
 * and stored it.
 */
export interface RoomEventLog extends Pick<
  EventStore,
  "all" | "compactedBelow" | "has" | "allSince" | "compactBelow"
> {
  readonly append: (entry: StoredEvent) => Promise<Result<Appended, StoreFailure | NotTaken>>;
  /** Present on a log that is a slice of its holder's one log. */
  readonly shared?: SharedLog;
}

/** What a room is told about the one log it is a slice of. */
export interface SharedLog {
  /**
   * The device whose engine keeps the log. It holds every event before the room does, so the room
   * sends it none and pages it nothing.
   */
  readonly holder: PeerId;
  /**
   * The room this log is the slice of: the events of that top-level partition, and of none.
   * `undefined` when it is the holder's whole log.
   */
  readonly room: string | undefined;
  /**
   * Per author who has written where this reader may read, how far that author's whole run goes
   * for the reader: every event at or below it is one the log holds, or one this reader is not
   * owed. `partitions` is what the reader's access names; absent, the room's own slice.
   */
  readonly runs: (partitions?: readonly PartitionKey[]) => Cursors;
  /**
   * The events above `cursors` this reader may be sent, by author then sequence, with
   * {@link SharedLog.runs} as it stood when they were read: no event a run counts is missing
   * from them.
   */
  readonly scan: (
    cursors: Cursors,
    partitions?: readonly PartitionKey[],
  ) => Promise<
    Result<{ readonly entries: readonly StoredEvent[]; readonly runs: Cursors }, StoreFailure>
  >;
  /** {@link SharedLog.runs} for one author; `undefined` when the log holds nothing of theirs. */
  readonly run: (author: PeerId, partitions?: readonly PartitionKey[]) => SeqNum | undefined;
  /** How many events the log has taken: a number that only grows, across restarts too. */
  readonly position: () => number;
  /**
   * Calls back with each event the log stored, once its transaction has committed, in the order
   * they were stored: one that came in through this room's own `append`, the holder's own
   * writes, another room's, and one judged again after it waited. This is what the room sends
   * on: an `append` only answers its sender.
   */
  readonly onStored: (listener: (entry: StoredEvent) => void) => Unsubscribe;
  /**
   * Calls back when the run of an author who writes in this room may have moved with no event
   * for this room: one of theirs was stored or set aside elsewhere.
   */
  readonly onRun: (listener: (author: PeerId) => void) => Unsubscribe;
}
