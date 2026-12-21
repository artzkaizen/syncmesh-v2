import type { PartitionKey, SyncEvent } from "@syncmesh/kernel";

import { StoreFailure, type Cursors, type StateCorrupt } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { relayEnvelope } from "@syncmesh/wire";

import type { RelayFrame } from "./frames.js";
import type { Sender } from "./sender.js";
import type { Repair, RoomState } from "./state.js";

import { relayedFrame, rowsFrame } from "./frames.js";
import { heardPosition } from "./reader-position.js";

/** When a blank needs repair, the position follows the repair on the same socket. */
export async function liveRepair(
  room: RoomState,
  event: SyncEvent,
  position: number,
): Promise<Repair | undefined> {
  const standing = await room.store.shared?.standing?.(event);
  if (standing === undefined) return undefined;
  if (standing.isErr()) return Result.err(standing.error);
  if (standing.value === undefined) return undefined;
  return Result.ok({
    rows: rowsFrame(standing.value),
    position,
  });
}

/** Sends a blank without advancing the socket's position, followed by any repair it needs. */
export async function sendBlank(
  room: RoomState,
  sender: Sender,
  event: SyncEvent,
  wire: Uint8Array,
) {
  const standing = await room.store.shared?.standing?.(event);
  if (standing !== undefined && standing.isErr()) return Result.err(standing.error);
  sender.send(relayedFrame(wire, 0));
  if (standing?.value !== undefined) sender.send(rowsFrame(standing.value));
  return Result.ok(undefined);
}

/** What handing a reader the blanks it was not offered needs of the socket. */
export interface BlankReader {
  /** The reader's own positions, as its join said them. */
  readonly theirs: Cursors;
  /** How far into this room's log the reader said it was last told; 0 when it said nothing. */
  readonly heard: number;
  /** The partitions the socket's access names; absent in an open room. */
  readonly partitions: readonly PartitionKey[] | undefined;
  /** The live filter: a blank is sent where its event would have been. */
  readonly wants: (event: SyncEvent) => boolean;
}

/**
 * Hands a reader the blanks a shared log stored since the reader was last here that stand at or
 * below its own positions, each with the rows it names as they now stand
 * (plan/api-redesign.md, 15.0 part 3: whoever holds a blank hands it over in place of the event,
 * and a device that does hold the event removes it). A reader's catch-up starts above its
 * positions, and a reader that was handed a refused write by a device beside it has its position
 * past the blank. What it was told of the log before is not sent again: a long-lived device is
 * handed each blank once, not at every join. Nothing for a room that keeps its own log.
 */
export async function sendBlanks(
  room: RoomState,
  sender: Sender,
  reader: BlankReader,
): Promise<Result<void, StoreFailure | StateCorrupt>> {
  const { shared } = room.store;
  if (shared?.blanksSince === undefined || reader.theirs.size === 0) return Result.ok(undefined);
  const found = await shared.blanksSince(reader.heard, reader.theirs, reader.partitions);
  if (found.isErr()) return Result.err(found.error);
  for (const entry of found.value) {
    if (!reader.wants(entry.event)) continue;
    const wire = relayEnvelope(entry);
    if (wire === undefined)
      return Result.err(new StoreFailure({ message: "a stored blank has no signed envelope" }));
    const sent = await sendBlank(room, sender, entry.event, wire);
    if (sent.isErr()) return Result.err(sent.error);
  }
  return Result.ok(undefined);
}

/**
 * One socket's word of how far into this room's log it was last told (`heard`): sent behind the
 * join it belongs to, from a key the room may not have seated yet, and read when that join's
 * catch-up hands blanks over. All it can do is spare this same socket blanks it says it was
 * already offered; another lineage's position counts for nothing.
 */
export function heardMark(room: RoomState) {
  let mark: Extract<RelayFrame, { kind: "heard" }> | undefined;
  return {
    /** Takes a `heard` frame, and forgets the last one at each join. Answers whether it took the frame. */
    note: (frame: RelayFrame): boolean => {
      if (frame.kind === "join") mark = undefined;
      if (frame.kind !== "heard") return false;
      mark = frame;
      return true;
    },
    at: (sender: Sender) =>
      mark === undefined ? 0 : heardPosition(room, sender, mark.epoch, mark.offset),
  };
}
