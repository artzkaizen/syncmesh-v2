/**
 * Runs something at once where it was not run lately, and else once for all the times it was asked
 * for meanwhile.
 */
export const createPace = (run: () => void, everyMs: number) => {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const go = (): void => {
    timer = undefined;
    last = performance.now();
    run();
  };
  return {
    ask: (): void => {
      if (timer !== undefined) return;
      const wait = last + everyMs - performance.now();
      if (wait <= 0) go();
      else timer = setTimeout(go, wait);
    },
    /** Runs now what was put off. */
    flush: (): void => {
      if (timer === undefined) return;
      clearTimeout(timer);
      go();
    },
    close: (): void => clearTimeout(timer),
  };
};
