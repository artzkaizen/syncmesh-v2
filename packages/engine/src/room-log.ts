import type {
  EventId,
  KeyedRecord,
  PartitionKey,
  PeerId,
  SeqNum,
  SyncEvent,
} from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";

import { TaggedError } from "@syncmesh/result";

import type { ValidationError } from "./errors.js";
import type { Unsubscribe } from "./listeners.js";
import type { StateCorrupt } from "./state-store.js";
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
  /** The holder keeps the write and will judge it again: it waits, and is not refused. */
  waiting?: boolean;
  message: string;
}> {}

/**
 * The seat that brought a write to a shared log: who a write that has to wait is charged to, and
 * what that seat's access names.
 */
export interface Brought {
  readonly seat: PeerId;
  /** The partitions the seat's access names; absent in an open room. */
  readonly partitions?: readonly PartitionKey[] | undefined;
}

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
  readonly append: (
    entry: StoredEvent,
    from?: Brought,
  ) => Promise<Result<Appended, StoreFailure | NotTaken>>;
  /** Present on a log that is a slice of its holder's one log. */
  readonly shared?: SharedLog;
}

/**
 * The key holder's signed answer to a run of one author's writes, as the holder of a shared log
 * hands it to its rooms (plan/api-redesign.md, 15.1 part 4).
 */
export interface LogAnswer {
  readonly author: PeerId;
  readonly seq: SeqNum;
  readonly through: SeqNum;
  /** The room the writes are in; `""` for writes in no partition. */
  readonly room: string;
  /** Whether the answer is the holder's last word on the writes: `accepted` or `refused`. */
  readonly final: boolean;
  /** The signed answer, `[core, sig]`. */
  readonly wire: Uint8Array;
  /** With a refusal answered again: the blank that stands for the write, as the log holds it. */
  readonly blank?: StoredEvent;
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
  /** A scheduling bound for one partition. Never a claim about the reader's whole run. */
  readonly partitionRun?: (author: PeerId, partition: PartitionKey) => SeqNum | undefined;
  /** How many events the log has taken: a number that only grows, across restarts too. */
  readonly position: () => number;
  /** Sum of committed events, including trimmed ones, in distinct top-level rooms. */
  readonly count?: (rooms: readonly string[]) => number;
  /**
   * Calls back with each event the log stored, once its transaction has committed, in the order
   * they were stored: one that came in through this room's own `append`, the holder's own
   * writes, another room's, and one judged again after it waited. This is what the room sends
   * on: an `append` only answers its sender. `position` is the log's position once it holds that
   * entry, which is what a frame carrying the entry says the log runs to: the position as it
   * stands when the frame is built may already count entries the reader has yet to be sent.
   */
  readonly onStored: (listener: (entry: StoredEvent, position: number) => void) => Unsubscribe;
  /**
   * Calls back when the run of an author who writes in this room may have moved with no event
   * for this room: one of theirs was stored or set aside elsewhere.
   */
  readonly onRun: (listener: (author: PeerId) => void) => Unsubscribe;
  /**
   * Calls back with each answer the holder signs for a write of this room, after the
   * transaction that judged it has committed. Absent on a holder that signs none.
   */
  readonly onAnswer?: (listener: (answer: LogAnswer) => void) => Unsubscribe;
  /**
   * The answer to a write the log has judged before: what a sender that offers it again is
   * told. Accepted, when what the log holds at its id is that very event, bytes and all;
   * refused, with the blank that stands for it, when a blank does. `undefined` when the log
   * holds neither: it does not say what it cannot know of a write below its floor.
   */
  readonly answered?: (entry: StoredEvent) => Promise<LogAnswer | undefined>;
  /**
   * The answers a seat is still owed for writes it brought for other authors, read off what the
   * log holds at each: accepted where the write stands, refused where its blank does
   * (plan/api-redesign.md, 15.0 part 3). A carrier is told them each time it is seated, until
   * the author has been answered itself or the history they stood in is trimmed.
   */
  readonly owed?: (carrier: PeerId) => Promise<readonly LogAnswer[]>;
  /** The author of writes `seq..through` was told their answer itself: nobody carries it on. */
  readonly told?: (author: PeerId, seq: SeqNum, through: SeqNum) => void;
  /**
   * The rows a blank names, as the holder keeps them now, as one page of the snapshot codec;
   * `undefined` when it keeps none of them. What goes out with a blank (plan/api-redesign.md,
   * 15.0 part 3). Only records in the blank's own partition, and none of a table whose
   * visibility the holder decides row by row: a blank names keys its author chose, and a key is
   * no proof of a right to read the row another partition keeps under it.
   */
  readonly standing?: (
    blank: Pick<SyncEvent, "partition" | "blank">,
  ) => Promise<Result<Uint8Array | undefined, StoreFailure | StateCorrupt>>;
  /**
   * The blanks the log stored after position `at` that stand at or below a reader's own
   * positions, in the rooms its slice covers: the ones no catch-up above its positions would
   * send it. A reader that holds a write a blank ruled out while it was away has its position
   * past the blank, and is handed it by this (plan/api-redesign.md, 15.0 part 3).
   */
  readonly blanksSince?: (
    at: number,
    cursors: Cursors,
    partitions?: readonly PartitionKey[],
  ) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /**
   * The rows as they stand of every room this reader's slice covers, for a reader with nothing
   * or one below the floor (plan/api-redesign.md, 15.1 part 7): the room's own, the rows in no
   * partition, and each partition its access names. Per room, pages of the snapshot codec, the
   * holder's signed statement over them and how far each author's run goes for that room alone;
   * beside them, the rows of tables whose visibility the holder decides, which no statement
   * covers. `undefined` when a room of the slice holds a document, which rows do not carry: no
   * position may be claimed by them. Absent on the holder's whole log.
   */
  readonly standingRows?: (partitions?: readonly PartitionKey[]) => Promise<
    Result<
      | {
          readonly sets: readonly {
            readonly room: string;
            readonly pages: readonly Uint8Array[];
            readonly statement: Uint8Array;
            readonly coverage: Cursors;
          }[];
          readonly gated: readonly KeyedRecord[];
        }
      | undefined,
      StoreFailure
    >
  >;
}
