import type { PeerId, SyncEvent } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { topPartition } from "@syncmesh/kernel";
import { encodeCbor, snapshotHash } from "@syncmesh/wire";

import type { Sender } from "./sender.js";
import type { Fanned, Repair, RoomState } from "./state.js";

import { ackFrame, relayedFrame } from "./frames.js";

/** Only this room uses the translation back to the server's blank log. A miss replays repairs. */
const recent = new WeakMap<RoomState, Map<string, number>>();
const LIMIT = 4096;

interface Reader {
  paged: boolean;
  readonly epoch: string;
  readonly offset: () => number;
}

const readers = new WeakMap<Sender, Reader>();
const lastAck = new WeakMap<Sender, { id: string; offset: number }>();

/** A retry can repeat an acknowledgement on this seat, never claim a later repair. */
export function acknowledgeStored(sender: Sender, id: string, position?: number): void {
  if (position !== undefined) lastAck.set(sender, { id, offset: position });
  const previous = lastAck.get(sender);
  sender.send(ackFrame(id, previous?.id === id ? previous.offset : 0));
}

/**
 * A visibility token is comparable only within one set of organizations. Count
 * unpartitioned events once and each granted top-level room once. The holder
 * and standalone rooms keep their ordinary log position.
 */
export function readerEpoch(room: RoomState, sender: Sender, peer: PeerId, grant?: Grant): string {
  const shared = room.store.shared;
  const count = shared?.count;
  readers.delete(sender);
  lastAck.delete(sender);
  if (!count || !grant || peer === shared?.holder) return room.epoch;
  const rooms = [...new Set(["", ...grant.partitions.map(topPartition)])].sort();
  const epoch = snapshotHash(encodeCbor(["syncmesh/visibility", room.epoch, rooms]));
  const history = recent.get(room) ?? new Map<string, number>();
  recent.set(room, history);
  const offset = () => {
    const at = count(rooms);
    const key = positionKey(epoch, at);
    history.set(key, room.offset());
    if (history.size > LIMIT) {
      const oldest = history.keys().next();
      if (!oldest.done) history.delete(oldest.value);
    }
    return at;
  };
  readers.set(sender, { epoch, offset, paged: false });
  return epoch;
}

const positionKey = (epoch: string, offset: number) => JSON.stringify([epoch, offset]);

/** Unknown, evicted and previous-lineage positions cannot suppress a repair. */
export function heardPosition(room: RoomState, sender: Sender, epoch: string, at: number) {
  const reader = readers.get(sender);
  if (!reader) return epoch === room.epoch ? at : 0;
  if (epoch !== reader.epoch || at === 0) return 0;
  return recent.get(room)?.get(positionKey(epoch, at)) ?? 0;
}

export const readerOffset = (room: RoomState, sender: Sender) =>
  readers.get(sender)?.offset() ?? (room.store.shared?.count && room.trust ? 0 : room.offset());

/** A slow admission check can let live sends precede the scan for missed blanks. */
export function readerCaughtUp(sender: Sender): void {
  const reader = readers.get(sender);
  if (reader) reader.paged = true;
}

/** Capture before enqueuing. A later commit can move the counters while a repair is read. */
export function committedOffsets(room: RoomState, position: number) {
  const offsets = new Map<string, number>();
  for (const { sender } of room.clients.values()) {
    const reader = readers.get(sender);
    if (reader && !offsets.has(reader.epoch)) offsets.set(reader.epoch, reader.offset());
  }
  return (sender: Sender) => {
    const reader = readers.get(sender);
    if (reader === undefined) return position;
    return reader.paged ? (offsets.get(reader.epoch) ?? 0) : 0;
  };
}

/** Encode once for each distinct position. A repair still precedes its position. */
export function offerCommitted(
  room: RoomState,
  wire: Uint8Array,
  event: SyncEvent,
  offset: (sender: Sender) => number,
  repair: Repair | undefined,
): Fanned {
  const encoded = new Map<number, Uint8Array>();
  let receivers = 0;
  let frames = 0;
  for (const client of room.clients.values()) {
    if (event.blank === undefined && client.peer === event.peerId) continue;
    const at = offset(client.sender);
    const progress = repair === undefined ? at : 0;
    const frame = encoded.get(progress) ?? relayedFrame(wire, progress);
    encoded.set(progress, frame);
    const offered = client.offer(
      frame,
      event,
      repair?.map(({ rows }) => ({ rows, position: at })),
    );
    if (offered.sent) receivers++;
    frames += offered.frames;
  }
  return { receivers, frames };
}
