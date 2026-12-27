import type {
  Brought,
  Hub,
  Logger,
  LogAnswer,
  StoreFailure,
  StoredEvent,
  ValidationError,
} from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";
import type { AnswerVerdict } from "@syncmesh/wire";

import { NotTaken, entitles } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { Carried, CarrierLog } from "./carrier-log.js";
import type { Outcome } from "./room-slice.js";

import { eventRoom } from "./server-log.js";

/**
 * What a server settles about an arriving write beside judging it (plan/api-redesign.md, 15.1
 * parts 4 and 5): whether access stands behind it, who brought it for another author, and what
 * its author is told when the server failed on it for a reason of its own.
 *
 * @module
 */

/** One write as it reaches a server's log: the entry, and the seat that brought it. */
export interface Arriving {
  readonly entry: StoredEvent;
  /** Absent for a write the log judges again, and for the server's own. */
  readonly from?: Brought | undefined;
}

export const notTaken = (event: SyncEvent, why: string, more: { verdict?: ValidationError } = {}) =>
  Result.err(
    new NotTaken({ id: event.id, message: `the server did not take this write: ${why}`, ...more }),
  );

/** Whether any access record stands behind a write: its bringer's, or its author's. */
export const granted = (
  event: SyncEvent,
  from: Brought | undefined,
  access: (device: PeerId) => readonly PartitionKey[] | undefined,
): boolean => {
  const names = (partitions: readonly PartitionKey[] | undefined) =>
    partitions !== undefined &&
    (event.partition === undefined || partitions.includes(event.partition));
  return names(from?.partitions) || names(access(event.peerId));
};

/** The writes of a batch a seat other than their author brought: who is owed their answers. */
const brought = (items: readonly Arriving[]): Carried[] =>
  items.flatMap(({ entry: { event }, from }) =>
    from === undefined ||
    from.seat === event.peerId ||
    event.blank !== undefined ||
    // the answer says of whom it is and what became of the write: for a seat that may read it
    (from.partitions !== undefined && !entitles(from.partitions, event))
      ? []
      : [
          {
            author: event.peerId,
            seq: event.seqNum,
            carrier: from.seat,
            room: eventRoom(event.partition),
          },
        ],
  );

/**
 * Settles a write a socket brought that the server could not judge or store for a reason of its
 * own: the database failed, or a rule walked a table this server does not hold whole. Its author
 * is answered `later`, which a device acts on by offering the write again after a wait that
 * doubles, and the cause is logged. A blank is nobody's write to send again.
 */
export const failedLater = (
  { event }: StoredEvent,
  failure: StoreFailure,
  told: {
    readonly log: Pick<Logger, "error">;
    readonly answers: Hub<LogAnswer>;
    readonly answer: (
      about: Pick<SyncEvent, "peerId" | "partition">,
      span: readonly [SeqNum, SeqNum],
      verdict: AnswerVerdict,
    ) => LogAnswer;
  },
): Outcome => {
  told.log.error(
    "storage.notice",
    "the server could not judge a write for a reason of its own: its author is told to send it again later",
    { cause: failure, fields: { event: event.id } },
  );
  if (event.blank === undefined)
    told.answers.emit(told.answer(event, [event.seqNum, event.seqNum], "later"));
  return notTaken(event, failure.message);
};

/**
 * Notes, before any answer is said, the seats that brought writes of other authors: a carrier
 * that is gone by the time its answer is signed is told when it is next seated.
 */
export async function noteBrought(
  carriers: Pick<CarrierLog, "note">,
  log: Pick<Logger, "warn">,
  items: readonly Arriving[],
): Promise<void> {
  const carried = brought(items);
  if (carried.length === 0) return;
  const noted = await carriers.note(carried);
  if (noted.isErr())
    log.warn("storage.notice", "a carried write's carrier was not noted", { cause: noted.error });
}
