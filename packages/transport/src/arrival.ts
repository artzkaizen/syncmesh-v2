/** A link that got slower is believed soon, and one that got faster only after it stayed so. */
const [SLOWER, FASTER] = [0.6, 0.2];
/** What takes longer than this for something small is as good as no link. */
const CRAWLS_MS = 3000;
/** A first answer that takes longer than this says that the link is slow. */
const LONG_MS = 1000;

/**
 * How long something small takes over a link, there and back, from the questions it answers. One that
 * is still open says that it takes at least as long as it has been open.
 *
 * @param isJudged Whether that goes for a link as well that never answered: only where the far side
 *   is known to answer such questions, and once it takes longer than an answer may.
 */
export const createArrival = (usualMs: number, isJudged: () => boolean) => {
  let usual = usualMs;
  let isKnown = false;
  const expected = (openSince: number | undefined): number | undefined => {
    const open = openSince === undefined ? 0 : performance.now() - openSince;
    if (isKnown) return Math.max(usual, open);
    return open > LONG_MS && isJudged() ? open : undefined;
  };
  return {
    usual: (): number => usual,
    /** A question was answered after so long. */
    took: (ms: number): void => {
      const share = ms > usual ? SLOWER : FASTER;
      usual = isKnown ? (1 - share) * usual + share * ms : ms;
      isKnown = true;
    },
    /** What it takes now, with a question open since then; nothing until one was answered. */
    expected,
    /** Whether it is so slow that it is of no use. */
    crawls: (openSince: number | undefined): boolean => (expected(openSince) ?? 0) > CRAWLS_MS,
  };
};

/** Says each time it is called and what is read is not what it was the last time. */
export const createTurn = (read: () => string, turned: (() => void) | undefined) => {
  let was = read();
  return (): void => {
    const now = read();
    if (now === was) return;
    was = now;
    turned?.();
  };
};
