import type { Cursors } from "@syncmesh/engine";
import type { PartitionKey, SyncEvent } from "@syncmesh/kernel";

import { relayEnvelope } from "@syncmesh/wire";

import type { RelayFrame } from "./frames.js";
import type { Sender } from "./sender.js";
import type { RoomState } from "./state.js";

import { relayedFrame, rowsFrame } from "./frames.js";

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
): Promise<void> {
  const { shared } = room.store;
  if (shared?.blanksSince === undefined || reader.theirs.size === 0) return;
  const found = await shared.blanksSince(reader.heard, reader.theirs, reader.partitions);
  for (const entry of found.unwrapOr([])) {
    const wire = reader.wants(entry.event) ? relayEnvelope(entry) : undefined;
    if (wire === undefined) continue;
    // no position is said with it: the pages that follow say how far the log runs
    sender.send(relayedFrame(wire, 0));
    const standing = await shared.standing?.(entry.event);
    if (standing !== undefined) sender.send(rowsFrame(standing));
  }
}

/**
 * One socket's word of how far into this room's log it was last told (`heard`): sent behind the
 * join it belongs to, from a key the room may not have seated yet, and read when that join's
 * catch-up hands blanks over. All it can do is spare this same socket blanks it says it was
 * already offered; another lineage's position counts for nothing.
 */
export function heardMark(room: Pick<RoomState, "epoch">) {
  let at = 0;
  return {
    /** Takes a `heard` frame, and forgets the last one at each join. Answers whether it took the frame. */
    note: (frame: RelayFrame): boolean => {
      if (frame.kind === "join") at = 0;
      if (frame.kind !== "heard") return false;
      at = frame.epoch === room.epoch ? frame.offset : 0;
      return true;
    },
    at: (): number => at,
  };
}
