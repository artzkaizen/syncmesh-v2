/** How often two linked radios meet: rarely while the link is quiet, and quickly for something big. */
export type Pace = "high" | "lowPower";

/** More packets than this in a second are no longer a note. */
const MANY = 16;
const SECOND_MS = 1000;
/** Nothing for this long, and the link is left to rest. */
const QUIET_MS = 2000;

/** Follows the packets of one link, and says when its radios should meet more often or less. */
export function createPace(set: (pace: Pace) => void) {
  let now: Pace | undefined;
  let [count, since] = [0, 0];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const to = (pace: Pace): void => {
    if (pace === now) return;
    now = pace;
    set(pace);
  };
  const rest = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => to("lowPower"), QUIET_MS);
  };
  rest();
  return {
    /** A packet went out or came in. */
    packet: (): void => {
      const at = performance.now();
      if (at - since > SECOND_MS) [count, since] = [0, at];
      count += 1;
      if (count > MANY) to("high");
      // one timer for a second of packets, and not one for each
      if (count === 1 || count > MANY) rest();
    },
    stop: (): void => clearTimeout(timer),
  };
}
