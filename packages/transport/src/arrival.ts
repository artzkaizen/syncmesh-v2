/** A link that got slower is believed soon, and one that got faster only after it stayed so. */
const [SLOWER, FASTER] = [0.6, 0.2];
/** What takes longer than this for something small is as good as no link. */
const CRAWLS_MS = 3000;

/**
 * How long something small takes over a link, there and back, from the questions it answers. One that
 * is still open says that it takes at least as long as it has been open.
 */
export const createArrival = (usualMs: number) => {
  let usual = usualMs;
  let isKnown = false;
  const expected = (openSince: number | undefined): number | undefined => {
    if (!isKnown) return undefined;
    return openSince === undefined ? usual : Math.max(usual, performance.now() - openSince);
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

/** Says each time it is called and something is so that was not the last time, or the other way round. */
export const createTurn = (isSo: () => boolean, turned: (() => void) | undefined) => {
  let was = isSo();
  return (): void => {
    if (isSo() === was) return;
    was = !was;
    turned?.();
  };
};
