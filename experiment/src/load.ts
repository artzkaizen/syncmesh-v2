/** How often it is looked at, which is about as often as a phone in the run has something to do. */
const EVERY_MS = 50;

/** What a run needed of the computer it was played on. */
export interface Load {
  /** How late it was with what was due, in milliseconds, at the worst twentieth of the time. */
  readonly late: number;
  /** The share of one processor core that was used, which is all a run has. */
  readonly busy: number;
}
/**
 * Beyond this what a device does waits for what the others do. A quiet computer is 1 to 10 ms late; at
 * 100 ms the slowest changes took ten times as long as they do there.
 */
const [MOST_LATE_MS, MOST_BUSY] = [40, 0.85];
export const isTooMuch = ({ late, busy }: Load): boolean => late > MOST_LATE_MS || busy > MOST_BUSY;

/**
 * How well this computer keeps up. All devices of a run share it, so where it does not, every delay
 * is longer, and says nothing about the links.
 */
export const watchLoad = () => {
  const [began, before] = [performance.now(), process.cpuUsage()];
  const late: number[] = [];
  let due = performance.now() + EVERY_MS;
  const timer = setInterval(() => {
    const now = performance.now();
    late.push(Math.max(0, now - due));
    due = now + EVERY_MS;
  }, EVERY_MS);
  return {
    stop: (): Load => {
      clearInterval(timer);
      const { user, system } = process.cpuUsage(before);
      return {
        busy: (user + system) / 1000 / (performance.now() - began),
        late: Math.round(late.sort((x, y) => x - y)[Math.floor(late.length * 0.95)] ?? 0),
      };
    },
  };
};
