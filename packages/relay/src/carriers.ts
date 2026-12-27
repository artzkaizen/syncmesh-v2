import type { Brought, LogAnswer, StoredEvent } from "@syncmesh/engine";
import type { SyncEvent } from "@syncmesh/kernel";

import type { Sender } from "./sender.js";
import type { RoomState } from "./state.js";

import { readsPartition, sayAnswer } from "./shared-log.js";

/**
 * Who carries the key holder's answers in a room over a shared log (plan/api-redesign.md, 15.0
 * part 3): the seat that brought a write its author did not send itself is told the answer, on
 * the socket it has when the answer is signed and at each seating afterwards, until the author
 * has heard it itself.
 *
 * @module
 */

/** The most carried writes a room remembers the carrier of. */
const MOST_CARRIED = 4096;

/**
 * Notes the socket that carried in a write its author did not send itself (`RoomState.carried`).
 * Never for a blank, which is no write of the author it names, and only for a seat that may
 * read the write's partition: the answer says of whom it is and what became of it. Answers
 * whether it was noted.
 */
export function noteCarrier(room: RoomState, event: SyncEvent, sender: Sender): boolean {
  if (room.store.shared === undefined || event.blank !== undefined) return false;
  if (room.clients.get(event.peerId)?.sender === sender) return false;
  if (!readsPartition(room, sender, event)) return false;
  room.carried.set(event.id, sender);
  const oldest = room.carried.size > MOST_CARRIED ? room.carried.keys().next().value : undefined;
  if (oldest !== undefined) room.carried.delete(oldest);
  return true;
}

/**
 * Whether the seat behind `sender` is one to carry the answer to `event` to its author: the
 * author is not here to be told itself, and the seat may read the write the answer is about.
 */
const mayCarry = (room: RoomState, sender: Sender, event: SyncEvent): boolean =>
  !room.clients.has(event.peerId) && readsPartition(room, sender, event);

/**
 * What a socket that offered a write the log had judged before is told beside its
 * acknowledgement: the blank where one stands for the write, its author or not, and the signed
 * answer when it is the author's own socket or a seat that can carry it to an author not here.
 */
export async function answerOffered(
  room: RoomState,
  sender: Sender,
  held: StoredEvent,
  answer: LogAnswer,
): Promise<void> {
  const own = room.clients.get(held.event.peerId)?.sender === sender;
  const signed = own || mayCarry(room, sender, held.event);
  if (signed || answer.blank !== undefined) await sayAnswer(room, sender, answer, signed);
  // the author heard the last word itself: nobody is owed it to carry any longer
  if (own && answer.final) room.store.shared?.told?.(answer.author, answer.seq, answer.through);
}

/** The seat behind a socket, as a shared log is told who brought a write. */
const seatOf = (room: RoomState, sender: Sender): Brought | undefined => {
  for (const client of room.clients.values())
    if (client.sender === sender)
      return { seat: client.peer, partitions: client.granted?.partitions };
  return undefined;
};

/**
 * Appends one entry a socket brought, charged to that socket's seat while it waits. The carrier
 * is noted before the append, because the holder's answer is said inside it, and taken back
 * unless the log stored the write or keeps it waiting: a write it refused or already held is
 * nobody's to carry an answer for.
 */
export async function appendBrought(
  room: RoomState,
  entry: StoredEvent,
  from: Sender | undefined,
): ReturnType<RoomState["store"]["append"]> {
  const carried = from !== undefined && noteCarrier(room, entry.event, from);
  const stored = await room.store.append(
    entry,
    from === undefined ? undefined : seatOf(room, from),
  );
  const kept = stored.isOk()
    ? stored.value !== "held"
    : stored.error._tag === "NotTaken" && stored.error.waiting === true;
  if (carried && !kept) room.carried.delete(entry.event.id);
  return stored;
}
