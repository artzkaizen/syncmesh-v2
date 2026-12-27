import type { Cursors } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";

/** The authors with a write waiting in `room`. */
export const waitingIn = (
  waiting: ReadonlyMap<PeerId, ReadonlyMap<SeqNum, string>>,
  room: string,
): readonly PeerId[] =>
  [...waiting].flatMap(([author, seqs]) => ([...seqs.values()].includes(room) ? [author] : []));

/**
 * Per author who writes or has a write waiting in one room, how far that author's whole run goes
 * for a reader of that room alone: what the statement over that room's rows stands for.
 */
export const runsIn = (
  room: string,
  authors: readonly PeerId[],
  run: (readers: ReadonlySet<string>, author: PeerId) => SeqNum | undefined,
): Cursors => {
  const found = new Map<PeerId, SeqNum>();
  for (const author of authors) {
    const at = run(new Set([room]), author);
    if (at !== undefined) found.set(author, at);
  }
  return found;
};
