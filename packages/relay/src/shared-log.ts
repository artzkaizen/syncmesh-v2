import type {
  Brought,
  Coverage,
  Cursors,
  LogAnswer,
  SharedLog,
  StoredEvent,
} from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";

import { entitles } from "@syncmesh/engine";
import { eventId, topPartition } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { isRelayable, relayEnvelope, type Grant } from "@syncmesh/wire";

import type { Sender } from "./sender.js";
import type { Client, RoomState } from "./state.js";

import {
  ackFrame,
  helloFrame,
  pageFrame,
  relayedFrame,
  roomAnswerFrame,
  rowsFrame,
  seatedFrame,
} from "./frames.js";

/**
 * A room over a slice of a log its holder keeps (`RoomEventLog.shared`; plan/api-redesign.md, 15.1):
 * what the room hears from that log, and how it tells a socket how far an author's run goes.
 *
 * @module
 */

const ZERO = Temporal.Duration.from({ seconds: 0 });

/** Whether an event the shared log stored is one this room offers its sockets. */
const offeredHere = (room: RoomState, shared: SharedLog, event: SyncEvent): boolean => {
  if (shared.room === undefined || event.partition === undefined) return true;
  const at = String(topPartition(event.partition));
  return at === shared.room || room.entitled.has(at);
};

/**
 * Subscribes a room to the shared log it is a slice of: an event the log stored that did not
 * come in through this room is fanned out to whoever here may read it, and a run that moved with
 * no event for this room is said to its sockets. Nothing for a room that keeps its own log.
 *
 * @returns The way to stop hearing it.
 */
export function hearSharedLog(room: RoomState): () => void {
  const { shared } = room.store;
  if (shared === undefined) return () => undefined;
  const offStored = shared.onStored((entry, position) => {
    if (!offeredHere(room, shared, entry.event)) return;
    const { id, peerId: author, seqNum } = entry.event;
    // counted from the commit until it has gone out: a run said meanwhile stops below it
    room.unsent.set(author, (room.unsent.get(author) ?? new Set()).add(seqNum));
    room.enqueue(async () => {
      room.unsent.get(author)?.delete(seqNum);
      const wire = relayEnvelope(entry);
      if (wire === undefined) return;
      room.appended(entry);
      // the log's position at this entry, never its tail: a reader that has folded this frame
      // has folded what the log held up to here, and nothing stored since
      const frame = relayedFrame(wire, position);
      const { blank } = entry.event;
      // the author already holds what it wrote, on whichever socket it is here with; a blank is
      // the key holder's, and its author is sent it like everyone else
      const fanned = room.toInterested(
        frame,
        entry.event,
        blank === undefined ? author : undefined,
      );
      // the sender pays for the sends it caused, and the room does too (gap audit №7)
      room.clients.get(author)?.charge?.(fanned.frames);
      room.budget.charge("fanout", fanned.frames);
      room.report({
        type: "relay.event",
        sizes: { bytes: wire.byteLength, receivers: fanned.receivers },
        duration: ZERO,
      });
      // the author's answer: its `append` said nothing of an event the log stored
      if (author !== shared.holder && blank === undefined)
        room.clients.get(author)?.sender.send(ackFrame(id, position));
      // with a blank go the rows it names, as they now stand (plan/api-redesign.md, 15.0 part 3)
      const standing = blank === undefined ? undefined : await shared.standing?.(entry.event);
      if (standing !== undefined) room.toInterested(rowsFrame(standing), entry.event);
    });
  });
  const offAnswer = shared.onAnswer?.((answer) =>
    room.enqueue(async () => {
      for (const sender of answerSeats(room, answer)) await sayAnswer(room, sender, answer);
    }),
  );
  const offRun = shared.onRun((author) => {
    for (const client of room.clients.values()) client.nudge?.(author);
  });
  return () => {
    offStored();
    offRun();
    offAnswer?.();
  };
}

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
 * The sockets here an answer is for: its author's when it is seated, or else whichever carried
 * the writes it answers in. A carrier is told once, and forgotten.
 */
function answerSeats(room: RoomState, answer: LogAnswer): readonly Sender[] {
  const own = room.clients.get(answer.author)?.sender;
  const carriers = new Set<Sender>();
  for (let seq = Number(answer.seq); seq <= answer.through; seq += 1) {
    // SAFETY: a number between two sequence numbers of one answer is a sequence number
    const id = eventId(answer.author, seq as SeqNum);
    const carrier = room.carried.get(id);
    if (carrier !== undefined) carriers.add(carrier);
    room.carried.delete(id);
  }
  return own === undefined ? [...carriers] : [own];
}

/** Whether the seat behind `sender` may read `event`'s partition: any seat in an open room. */
function readsPartition(room: RoomState, sender: Sender, event: SyncEvent | undefined): boolean {
  if (event === undefined) return false;
  if (room.trust === undefined) return true;
  for (const client of room.clients.values())
    if (client.sender === sender)
      return client.granted !== undefined && entitles(client.granted.partitions, event);
  return false;
}

/**
 * Tells one socket the key holder's answer to a write (plan/api-redesign.md, 15.1 part 4). An
 * answer given again to a refused write brings the blank that stands for it, and the rows the
 * blank names as they now stand: the socket may never have been sent either. `signed` false
 * hands over the blank and its rows without the answer: what a socket that is not the write's
 * author is owed for offering it.
 */
export async function sayAnswer(
  room: RoomState,
  sender: Sender | undefined,
  answer: LogAnswer,
  signed = true,
): Promise<void> {
  if (sender === undefined) return;
  if (signed) sender.send(roomAnswerFrame(answer.wire));
  const wire = answer.blank === undefined ? undefined : relayEnvelope(answer.blank);
  if (wire === undefined) return;
  // the rows go only to a seat that may read the blank's partition, and so does the blank
  if (!readsPartition(room, sender, answer.blank?.event)) return;
  sender.send(relayedFrame(wire, room.offset()));
  const standing =
    answer.blank === undefined
      ? undefined
      : await room.store.shared?.standing?.(answer.blank.event);
  if (standing !== undefined) sender.send(rowsFrame(standing));
}

/** What the holder of a shared log is offered of an event the room fans out: nothing, it has it. */
export const UNOFFERED: Pick<Client, "offer"> = { offer: () => ({ sent: false, frames: 0 }) };

/**
 * What seating one socket means over a shared log: the partitions its access names are ones an
 * event stored elsewhere is offered here for, the log's holder is told apart, and the position
 * the hello carries is this reader's own. In a room that keeps its own log, the room's cursors.
 */
export function sharedSeat(room: RoomState, peer: PeerId, grant: Grant | undefined) {
  const { shared } = room.store;
  for (const partition of grant?.partitions ?? [])
    room.entitled.add(String(topPartition(partition)));
  const cursors = shared?.runs(grant?.partitions) ?? room.cursors();
  const { keepaliveMs, epoch, durable } = room;
  const answers = shared?.onAnswer !== undefined;
  return {
    holds: shared?.holder === peer,
    cursors,
    /** The hello this seat is greeted with, at the version the join selected. */
    hello: (version: number) =>
      helloFrame(version, keepaliveMs, epoch, cursors, room.floor(), durable, answers),
  };
}

/**
 * What the holder of a shared log is sent in place of a catch-up: the grants the room holds and
 * an empty last page, since every event is its own already, and who is seated here now, since it
 * signs for what it holds to the authors who are here and nobody told it of the ones who sat
 * down before it did.
 */
export function greetHolder(room: RoomState, sender: Sender, holder: PeerId): void {
  sender.send(pageFrame(room.grants.all(), [], false, room.offset()));
  for (const seated of room.clients.keys()) if (seated !== holder) sender.send(seatedFrame(seated));
}

/**
 * The coverage a catch-up over a shared log ends with: per author, how far the run goes for this
 * reader, where that is past what the reader said it holds. A run stops below an admitted entry
 * that cannot leave: nothing will send it, so nothing may claim it.
 */
export function claimedCoverage(
  runs: Cursors,
  theirs: Cursors,
  admitted: readonly StoredEvent[],
  scope: string,
): Coverage {
  const stuck = new Map<PeerId, SeqNum>();
  for (const entry of admitted) {
    if (isRelayable(entry)) continue;
    const { peerId, seqNum } = entry.event;
    const lowest = stuck.get(peerId);
    if (lowest === undefined || seqNum < lowest) stuck.set(peerId, seqNum);
  }
  const synced = new Map<PeerId, SeqNum>();
  for (const [author, run] of runs) {
    const hole = stuck.get(author);
    // SAFETY: one below a sequence number that is above another is itself a sequence number
    const at = hole === undefined || hole > run ? run : ((hole - 1) as SeqNum);
    if (at > (theirs.get(author) ?? 0)) synced.set(author, at);
  }
  return { synced, local: new Map(), scope };
}

/** `run`, stopped below the first event the room has yet to send: nothing is claimed ahead of its frame. */
const sentRun = (
  run: SeqNum | undefined,
  unsent: ReadonlySet<number> | undefined,
): SeqNum | undefined => {
  if (run === undefined || unsent === undefined || unsent.size === 0) return run;
  const first = Math.min(...unsent);
  if (first > run) return run;
  // SAFETY: one below a sequence number, or none when that is the first
  return first > 1 ? ((first - 1) as SeqNum) : undefined;
};

/** What telling one socket about runs needs of the socket and its seat. */
export interface RunClaimsDeps {
  readonly shared: SharedLog;
  /** The partitions the socket's access names; absent in an open room. */
  readonly partitions: readonly PartitionKey[] | undefined;
  /** The slice the socket is served, as its coverage names it; `undefined` when nothing is filtered. */
  readonly scope: () => string | undefined;
  readonly send: (frame: Uint8Array) => void;
  readonly offset: () => number;
  /** The sequences of an author the log has stored and the room has yet to send (`RoomState.unsent`). */
  readonly unsent: (author: PeerId) => ReadonlySet<number> | undefined;
}

/**
 * One socket's knowledge of how far each author's run goes, in a room over a shared log. The
 * room sends this socket the events of its own slice only, so an author who also writes
 * elsewhere leaves gaps here that nothing in this room fills: the socket is told the run instead,
 * with the same empty last page a filtered catch-up ends with (D23).
 */
export function createRunClaims(deps: RunClaimsDeps) {
  const { shared, partitions, scope, send, offset } = deps;
  /** Per author, the sequence this socket is known to hold everything it is owed below. */
  const told = new Map<PeerId, SeqNum>();
  const raise = (author: PeerId, seq: SeqNum): void => {
    if (seq > (told.get(author) ?? 0)) told.set(author, seq);
  };
  /** Says how far `author`'s run goes now, when that is past what the socket was told. */
  const claim = (author: PeerId): number => {
    const named = scope();
    if (named === undefined) return 0;
    const run = sentRun(shared.run(author, partitions), deps.unsent(author));
    if (run === undefined || run <= (told.get(author) ?? 0)) return 0;
    told.set(author, run);
    send(
      pageFrame([], [], false, offset(), {
        synced: new Map([[author, run]]),
        local: new Map(),
        scope: named,
      }),
    );
    return 1;
  };
  return {
    /** What the socket said it holds at its join, and what its catch-up claimed for it. */
    seed: (cursors: Cursors): void => {
      for (const [author, seq] of cursors) raise(author, seq);
    },
    /**
     * One event was sent to the socket: when it does not follow what the socket holds of its
     * author, the run is said behind it. Returns the frames that put on the socket.
     */
    sent: (event: SyncEvent): number => {
      if (event.seqNum === (told.get(event.peerId) ?? 0) + 1) {
        told.set(event.peerId, event.seqNum);
        return 0;
      }
      return claim(event.peerId);
    },
    claim,
  };
}

/**
 * Whether a room serves rows as they stand: its log is a slice that keeps rows, and the log's
 * holder is an issuer the room admits devices by. The statement over those rows is the holder's,
 * and a device seated by another issuer's word has nothing to check it against: such a room
 * refuses a joiner below its floor as a room with its own log does.
 */
export const servesStanding = (room: Pick<RoomState, "store" | "trust">): boolean => {
  const { shared } = room.store;
  return shared?.standingRows !== undefined && room.trust?.issuers.includes(shared.holder) === true;
};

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
