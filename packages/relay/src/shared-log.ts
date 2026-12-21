import type { Coverage, Cursors, SharedLog, StoredEvent } from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";

import { topPartition } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { isRelayable, relayEnvelope, type Grant } from "@syncmesh/wire";

import type { Sender } from "./sender.js";
import type { Client, RoomState } from "./state.js";

import { ackFrame, pageFrame, relayedFrame, seatedFrame } from "./frames.js";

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
  const offStored = shared.onStored((entry) => {
    if (!offeredHere(room, shared, entry.event)) return;
    const { id, peerId: author, seqNum } = entry.event;
    // counted from the commit until it has gone out: a run said meanwhile stops below it
    room.unsent.set(author, (room.unsent.get(author) ?? new Set()).add(seqNum));
    room.enqueue(async () => {
      room.unsent.get(author)?.delete(seqNum);
      const wire = relayEnvelope(entry);
      if (wire === undefined) return;
      room.appended(entry);
      const frame = relayedFrame(wire, room.offset());
      // the author already holds what it wrote, on whichever socket it is here with
      const fanned = room.toInterested(frame, entry.event, author);
      // the sender pays for the sends it caused, and the room does too (gap audit №7)
      room.clients.get(author)?.charge?.(fanned.frames);
      room.budget.charge("fanout", fanned.frames);
      room.report({
        type: "relay.event",
        sizes: { bytes: wire.byteLength, receivers: fanned.receivers },
        duration: ZERO,
      });
      // the author's answer: its `append` said nothing of an event the log stored
      if (author !== shared.holder)
        room.clients.get(author)?.sender.send(ackFrame(id, room.offset()));
    });
  });
  const offRun = shared.onRun((author) => {
    for (const client of room.clients.values()) client.nudge?.(author);
  });
  return () => {
    offStored();
    offRun();
  };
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
  return {
    holds: shared?.holder === peer,
    cursors: shared?.runs(grant?.partitions) ?? room.cursors(),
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
