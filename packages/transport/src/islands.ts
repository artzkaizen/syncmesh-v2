import type { Neighbourhood } from "./neighbourhood.js";

/** How often it is looked at who was heard. */
const TICK_MS = 5000;
/** One that was not heard for this long is gone. */
const HEARD_MS = 15_000;
/** A device that is a moment behind differs too: only one that goes on differing is asked. */
const DIFFERS_MS = 8000;
const FIRST_PAUSE_MS = 10_000;
const LAST_PAUSE_MS = 300_000;
/** Of all that hear the same stranger, about so many ask, and not all of them. */
const ASKING = 3;

/**
 * Finds the ones this device has no way to, though it has links enough.
 *
 * Two crowds that come near each other are each well connected, and on two networks side by side
 * everybody is: nobody looks for a link, and no note crosses. But they do not hold the same, and
 * each says in the air what it holds. So a device that goes on hearing somebody who holds something
 * else makes one link more. It asks seldom while that changes nothing, because in a crowd that
 * writes all the time everybody differs a little.
 */
export const createIslands = (deps: {
  readonly hood: Pick<Neighbourhood, "sawMark">;
  /** Whether this device looks for links anyway, and has no need of this. */
  readonly looks: () => boolean;
  /** Whether it is linked to, or reached another way. */
  readonly isReached: (key: string) => boolean;
  readonly ask: (key: string) => void;
  readonly tickMs?: number | undefined;
}) => {
  const { hood, looks, isReached, ask, tickMs = TICK_MS } = deps;
  const scale = tickMs / TICK_MS;
  const others = new Map<string, { since: number; at: number }>();
  let pause = FIRST_PAUSE_MS * scale;
  let next = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    for (const [key, { at }] of others) if (now - at > HEARD_MS * scale) others.delete(key);
    const strangers = [...others].filter(([, { since }]) => now - since > DIFFERS_MS * scale);
    if (strangers.length === 0) pause = FIRST_PAUSE_MS * scale;
    if (strangers.length === 0 || now < next || looks()) return;
    next = now + pause * (0.5 + Math.random());
    if (Math.random() * Math.max(ASKING, strangers.length) > ASKING) return;
    const [key] = strangers[Math.floor(Math.random() * strangers.length)] ?? [];
    if (key === undefined || isReached(key)) return void (key !== undefined && others.delete(key));
    pause = Math.min(LAST_PAUSE_MS * scale, pause * 2);
    ask(key);
  }, tickMs);
  return {
    /** Somebody is in the air, and says what it holds. */
    heard: (key: string, mark: number): void => {
      const at = performance.now();
      if (hood.sawMark(mark)) others.delete(key);
      else others.set(key, { at, since: others.get(key)?.since ?? at });
    },
    stop: (): void => clearInterval(timer),
  };
};
