import type { Search } from "@syncmesh/transport";

import { Result } from "@syncmesh/result";

/**
 * How often it is repeated while nobody is wanted in particular. A device that comes to the
 * network looks hard at first, and whoever hears it answers at once.
 */
const WAIT_EVERY_MS = 60_000;

/** Says that this device is here, over and over, as often as it is told to be found. */
export function createBeacon(deps: {
  /** The usual time between two announcements, while somebody is looked for. */
  readonly often: number;
  readonly announce: () => void;
  /** After each announcement; with why, where it did not leave. */
  readonly said: (failed?: string) => void;
}) {
  let beat: ReturnType<typeof setInterval> | undefined;
  const say = (): void => {
    const sent = Result.try(deps.announce);
    deps.said(sent.isErr() ? String(sent.error) : undefined);
  };
  return {
    say,
    pace: (how: Search): void => {
      clearInterval(beat);
      if (how === "off") return;
      say(); // found now, rather than one interval from now
      beat = setInterval(say, how === "look" ? deps.often : Math.max(deps.often, WAIT_EVERY_MS));
      // a repeating announcement is not a reason for a process to stay alive
      beat.unref?.();
    },
    stop: (): void => clearInterval(beat),
  };
}
