import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import type { RoomState } from "./state.js";

/**
 * Which access records one seat is handed, in a room that seats by them (plan/api-redesign.md,
 * 15.1 T3). A record names its device, the account behind it and every partition that account
 * is in, so a record naming a partition this seat's own access does not is handed over only
 * when the seat needs it: to judge an event it is being sent, written by that record's device.
 * A record naming nothing outside the seat's own partitions goes to it as before, which is what
 * lets two devices of one organization admit each other with no server in reach.
 *
 * What is still told: a device that writes in this seat's organization and is also in another
 * shows the other's name in its record. Leaving that out takes a record per partition, which
 * this build's access format does not have.
 */
export interface AccessView {
  /** The records a catch-up pages: every one naming nothing outside, and each author's of what it sends. */
  readonly paged: (authors: ReadonlySet<PeerId>) => readonly Uint8Array[];
  /** The record of `author` to hand over ahead of an event of theirs, when it was not handed yet. */
  readonly before: (author: PeerId) => Uint8Array | undefined;
  /** Whether a record arriving now is this seat's to be handed: a newer one of a device it knows, or one naming nothing outside. */
  readonly takes: (device: PeerId, partitions: readonly PartitionKey[] | undefined) => boolean;
}

/**
 * One seat's view of the room's access records. `own` is what the seat's access names; absent
 * in an open room, which hands every record to everyone as it always has.
 */
export function createAccessView(
  room: Pick<RoomState, "grants">,
  own: readonly PartitionKey[] | undefined,
): AccessView {
  /** The devices whose record this seat has been handed. */
  const handed = new Set<PeerId>();
  const within = (partitions: readonly PartitionKey[] | undefined): boolean =>
    own === undefined || partitions === undefined || partitions.every((p) => own.includes(p));
  return {
    paged: (authors) =>
      room.grants.entries().flatMap(({ device, wire, partitions }) => {
        if (!within(partitions) && !authors.has(device)) return [];
        handed.add(device);
        return [wire];
      }),
    before: (author) => {
      if (handed.has(author)) return undefined;
      const wire = room.grants.wire(author);
      if (wire !== undefined) handed.add(author);
      return wire;
    },
    takes: (device, partitions) => {
      if (!within(partitions) && !handed.has(device)) return false;
      handed.add(device);
      return true;
    },
  };
}
