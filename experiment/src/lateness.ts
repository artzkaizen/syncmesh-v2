/** How often it is looked at, which is about as often as a phone in the run has something to do. */
const EVERY_MS = 50;

/**
 * How late this computer is with what is due. All devices of a run share it, so where it is behind,
 * every delay is longer, and says nothing about the links.
 */
export const watchLateness = () => {
  const late: number[] = [];
  let due = performance.now() + EVERY_MS;
  const timer = setInterval(() => {
    const now = performance.now();
    late.push(Math.max(0, now - due));
    due = now + EVERY_MS;
  }, EVERY_MS);
  return {
    /** Stops, and answers in milliseconds how late it was at the worst twentieth of the time. */
    stop: (): number => {
      clearInterval(timer);
      return Math.round(late.sort((x, y) => x - y)[Math.floor(late.length * 0.95)] ?? 0);
    },
  };
};
