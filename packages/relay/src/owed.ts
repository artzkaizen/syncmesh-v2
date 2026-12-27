/**
 * The writes sent to a room that it has not acknowledged yet, each by its id. Kept apart from the
 * timers around it (`liveness.ts`) and free of imports, so that `formal/relay-liveness.tla.ts`
 * checks this very code.
 *
 * By id, and not as a number of them: an acknowledgement that comes late, after a question said that
 * its write arrived, would else count for a write sent after it, and that one could be lost unseen.
 */
export const createOwed = () => {
  const waiting = new Set<string>();
  return {
    /** One write left for the room. */
    sent: (id: string): void => void waiting.add(id),
    /** The room acknowledged one. */
    acked: (id: string): void => void waiting.delete(id),
    /** What waits now, which is what a question asked now is about. */
    mark: (): ReadonlySet<string> => new Set(waiting),
    /** A question was answered: what waited when it was asked arrived, acknowledged or not. */
    answered: (asked: ReadonlySet<string>): void => {
      for (const id of asked) waiting.delete(id);
    },
    any: (): boolean => waiting.size > 0,
    clear: (): void => waiting.clear(),
  };
};
