import type { Cursors } from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";

import { cursorPairs } from "@syncmesh/transport";
import { encodeCbor } from "@syncmesh/wire";

import type { RunClaimsDeps } from "./shared-log.js";

import { KIND } from "./frames.js";

/** A scheduling hint for verified events already sent. Older readers keep waiting for the gap. */
export const partitionReadyFrame = (partition: PartitionKey, through: Cursors): Uint8Array =>
  encodeCbor([KIND.partitionReady, partition, cursorPairs(through)]);

/** `run`, stopped below the first event the room has yet to send: nothing is claimed ahead of its frame. */
export const sentRun = (
  run: SeqNum | undefined,
  unsent: ReadonlySet<number> | undefined,
): SeqNum | undefined => {
  if (run === undefined || unsent === undefined || unsent.size === 0) return run;
  const first = Math.min(...unsent);
  if (first > run) return run;
  // SAFETY: one below a sequence number, or none when that is the first
  return first > 1 ? ((first - 1) as SeqNum) : undefined;
};

/** A waiting write in a different organization need not block an already verified event. */
export function partitionProgress(deps: RunClaimsDeps, told: Cursors) {
  const { shared, send } = deps;
  // Keep only the highest event actually sent in each partition. A wait can become
  // known after the event arrived, so recheck when the holder reports a changed run.
  const pending = new Map<PeerId, Map<PartitionKey, SeqNum>>();
  const remember = ({ peerId, seqNum, partition }: SyncEvent): void => {
    if (!shared.partitionRun || partition === undefined || seqNum <= (told.get(peerId) ?? 0))
      return;
    const entries = pending.get(peerId) ?? new Map<PartitionKey, SeqNum>();
    if (seqNum > (entries.get(partition) ?? 0)) entries.set(partition, seqNum);
    pending.set(peerId, entries);
  };
  const ready = (author: PeerId): number => {
    const entries = pending.get(author);
    if (!entries || !shared.partitionRun) return 0;
    let frames = 0;
    for (const [partition, seq] of entries) {
      if (seq > (told.get(author) ?? 0)) {
        const at = sentRun(shared.partitionRun(author, partition), deps.unsent(author));
        if (at === undefined || at < seq) continue;
        send(partitionReadyFrame(partition, new Map([[author, seq]])));
        frames++;
      }
      entries.delete(partition);
    }
    if (entries.size === 0) pending.delete(author);
    return frames;
  };
  return { remember, ready, pending };
}
