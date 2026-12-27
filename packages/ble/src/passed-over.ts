import type { Need } from "@syncmesh/transport";

/** Whoever has a place is found within this; after it only the ones that have none are left. */
const FIRST_WAIT_MS = 3000;
/** Not all of a few that are cut off together ask in the same moment. */
const spread = (ms: number): number => ms * (0.5 + Math.random());
const FIRST_PAUSE_MS = 10_000;
const LAST_PAUSE_MS = 300_000;
/** The usual tick, which a test makes shorter. */
const TICK_MS = 5000;

/**
 * Finds a way out for a few devices that have each other and nobody else.
 *
 * A device that has no link at all may ask one that is full, which lets go of somebody then. Three
 * that are linked to each other are not alone, and still cut off where everybody else around them is
 * full. So a device that looks for links and goes on hearing one that is full asks it after a while:
 * soon the first time, and then less and less often, because it may as well not be cut off at all.
 */
export const createPassedOver = (deps: {
  /** Whether this device looks for links. */
  readonly looks: () => boolean;
  /** Whether that one is linked to, or reached another way. */
  readonly isReached: (key: string) => boolean;
  readonly ask: (key: string) => void;
  readonly tickMs?: number | undefined;
}) => {
  const { looks, isReached, ask, tickMs = TICK_MS } = deps;
  const scale = tickMs / TICK_MS;
  /** Those that are full, and when each may be asked. */
  const full = new Map<string, number>();
  let pause = FIRST_PAUSE_MS * scale;
  let next = 0;
  return {
    /** Somebody is in the air, and says how it stands with its links. */
    heard: (key: string, need: Need): void => {
      if (!looks()) {
        full.clear();
        pause = FIRST_PAUSE_MS * scale;
        return;
      }
      const now = performance.now();
      if (need !== "full") return void full.delete(key);
      const due = full.get(key) ?? now + spread(FIRST_WAIT_MS * scale);
      full.set(key, due);
      if (now < due || now < next) return;
      full.delete(key);
      if (isReached(key)) return;
      next = now + spread(pause);
      pause = Math.min(LAST_PAUSE_MS * scale, pause * 2);
      ask(key);
    },
  };
};
