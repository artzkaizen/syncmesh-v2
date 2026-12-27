import type { Coverage, Cursors, RoomEventLog, StoreFailure, StoredEvent } from "@syncmesh/engine";

import { heldRuns } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import { roomCoverage, servable } from "./room-coverage.js";

/** Where a room's log stands as the room opens, and as entries land in it. */
export interface RoomPosition {
  /**
   * The log as it was read at open. A log the room keeps for itself is read whole; a shared one
   * (`RoomEventLog.shared`) only where the room serves blobs, for what its events say of them.
   */
  readonly log: readonly StoredEvent[];
  /** What a trim removed before this open: the start of each run. */
  readonly trimmed: Coverage;
  /**
   * Per author, how far the log goes unbroken (D13). Over a shared log the position is its
   * holder's: how far each author's whole run goes, for a reader of this room's own slice.
   */
  readonly cursors: () => Cursors;
  /** The runs the room itself holds and could sign for; nothing over a shared log. */
  readonly held: () => Cursors;
  readonly offset: () => number;
  /** One more entry in the log. Answers whether it moved a run the room keeps itself. */
  readonly note: (entry: StoredEvent) => boolean;
}

/**
 * Reads where a room's log stands. The floors are read before the log is walked, because they
 * are what the walk starts from: a log already trimmed holds no entry below its floor, and a
 * coverage seeded at zero would find every author's run beginning past a gap.
 */
export async function readRoomPosition(
  store: RoomEventLog,
  servesBlobs: boolean,
): Promise<Result<RoomPosition, StoreFailure>> {
  const { shared } = store;
  const log = shared === undefined || servesBlobs ? await store.all() : Result.ok([]);
  if (log.isErr()) return Result.err(log.error);
  const trimmed = await store.compactedBelow();
  if (trimmed.isErr()) return Result.err(trimmed.error);
  if (shared !== undefined)
    return Result.ok({
      log: log.value,
      trimmed: trimmed.value,
      cursors: () => shared.runs(),
      held: () => new Map(),
      offset: shared.position,
      note: () => false,
    });
  const coverage = roomCoverage(trimmed.value, log.value);
  let offset = log.value.length;
  return Result.ok({
    log: log.value,
    trimmed: trimmed.value,
    cursors: () => coverage.current().synced,
    held: () => heldRuns(coverage.current()),
    offset: () => offset,
    note: (entry) => {
      offset += 1;
      if (!servable(entry)) return false;
      coverage.note(entry.event);
      return true;
    },
  });
}
