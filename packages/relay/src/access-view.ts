import type { PeerId } from "@syncmesh/kernel";
import type { Frame } from "@syncmesh/transport";
import type { GrantReader } from "@syncmesh/wire";

import { cursorsFrame } from "@syncmesh/transport";
import { deviceRecord, sliceGrant } from "@syncmesh/wire";

import type { RoomState } from "./state.js";

/**
 * Which access records one seat is handed, in a room that seats by them (plan/api-redesign.md,
 * 15.1 T3). A device's access is a record per partition, each signed by itself, and a seat is
 * handed the ones about partitions it is in: none names an organization its device is not in,
 * the server's own included. A device sharing no partition is told of only when it wrote
 * something the seat is sent, which is then in no partition, and by the record that names none.
 */
export interface AccessView {
  /** Whether this seat has already been given this author's access record. */
  readonly knows: (author: PeerId) => boolean;
  /** The records a catch-up pages: every device's it shares a partition with, and each author's of what it sends. */
  readonly paged: (authors: ReadonlySet<PeerId>) => readonly Uint8Array[];
  /** The records of `author` to hand over ahead of an event of theirs, when none were handed yet. */
  readonly before: (author: PeerId) => Uint8Array | undefined;
  /** What this seat is handed of a device's access that has just changed, if anything. */
  readonly takes: (device: PeerId, wire: Uint8Array) => Uint8Array | undefined;
}

/**
 * One seat's view of the room's access records.
 *
 * @param reader The seat's own device, and the partitions its access names.
 */
export function createAccessView(
  room: Pick<RoomState, "grants">,
  reader: Required<GrantReader>,
): AccessView {
  /** The devices whose records this seat has been handed. */
  const handed = new Set<PeerId>();
  const hand = (device: PeerId, wire: Uint8Array | undefined): Uint8Array | undefined => {
    if (wire !== undefined) handed.add(device);
    return wire;
  };
  return {
    knows: (author) => handed.has(author),
    paged: (authors) =>
      room.grants.entries().flatMap(({ device, wire }) => {
        const cut =
          sliceGrant(wire, reader) ?? (authors.has(device) ? deviceRecord(wire) : undefined);
        return hand(device, cut) ?? [];
      }),
    before: (author) => {
      const wire = handed.has(author) ? undefined : room.grants.wire(author);
      return wire && hand(author, sliceGrant(wire, reader) ?? deviceRecord(wire));
    },
    takes: (device, wire) =>
      hand(
        device,
        sliceGrant(wire, reader) ?? (handed.has(device) ? deviceRecord(wire) : undefined),
      ),
  };
}

/**
 * A device that reads more than one organization reports its whole log. In a shared
 * room, each recipient sees its own delivery progress and the authors whose access
 * records it has received. A floor or a gap can name an author absent from the cursors.
 */
export function forwardCursors(
  room: Pick<RoomState, "store" | "trust" | "clients" | "toClients">,
  frame: Extract<Frame, { kind: "cursors" }>,
  bytes: Uint8Array = cursorsFrame(
    frame.from,
    frame.cursors,
    frame.ahead,
    frame.floor,
    frame.schemaVersion,
  ),
): void {
  const { shared } = room.store;
  if (shared === undefined || room.trust === undefined) {
    room.toClients(bytes, frame.from);
    return;
  }
  const { from, cursors, ahead, floor, schemaVersion } = frame;
  for (const { peer, access, sender } of room.clients.values()) {
    if (peer === from) continue;
    if (peer === shared.holder) {
      sender.send(bytes);
      continue;
    }
    const knows = (author: PeerId): boolean => author === peer || access?.knows(author) === true;
    // most devices know every author in it, and are told in the bytes it came in
    if (
      [cursors, ahead, floor].every((each) => each === undefined || [...each.keys()].every(knows))
    ) {
      sender.send(bytes);
      continue;
    }
    const visible = <T>(entries: ReadonlyMap<PeerId, T>) =>
      new Map([...entries].filter(([author]) => knows(author)));
    sender.send(
      cursorsFrame(
        from,
        visible(cursors),
        ahead === undefined ? undefined : visible(ahead),
        floor === undefined ? undefined : visible(floor),
        schemaVersion,
      ),
    );
  }
}
