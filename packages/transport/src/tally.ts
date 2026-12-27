/**
 * The frames handed to a link against the ones that came in over there, since both last agreed; and
 * the share of what went over it lately that failed. Without the grants, of which some are sent before
 * a session counts anything.
 */
export const createTally = (onMissed: () => void) => {
  const count = { sent: 0, came: 0, large: false };
  let agreed: { readonly sent: number; readonly came: number } | undefined = { sent: 0, came: 0 };
  let failing = 0;
  /** Counts what became of one question, or of what was sent before it: the last few tell most. */
  const judged = (failed: number): void => void (failing = 0.8 * failing + 0.2 * failed);
  return {
    judged,
    failing: (): number => failing,
    came: (): number => count.came,
    /** One came in. */
    heard: (): void => void (count.came += 1),
    /** One was handed over; behind a `large` one a question may be answered before it arrives. */
    sent: (isCounted: boolean, large: boolean): void => {
      if (isCounted) count.sent += 1;
      count.large ||= large;
    },
    /** How many had been handed over, where all of them were small. */
    mark: (): number | undefined => {
      const sent = count.large ? undefined : count.sent;
      count.large = false;
      return sent;
    },
    /** Whether as many came in over there as were sent here, since the last time both agreed. */
    compare: (sent: number | undefined, came: number): void => {
      const handed = sent === undefined || agreed === undefined ? 0 : sent - agreed.sent;
      const arrived = agreed === undefined ? 0 : came - agreed.came;
      const missed = arrived < handed;
      judged(missed ? (handed - arrived) / handed : 0);
      agreed = sent === undefined ? undefined : { sent, came };
      if (missed) onMissed();
    },
  };
};
