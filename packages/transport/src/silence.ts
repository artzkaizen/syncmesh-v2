import type { LinkHealth, LinkHealthDeps } from "./link-health.js";

import { askFrame, readAlive } from "./link-health.js";
import { DEFAULT_KEEPALIVE_MS, SILENCE_FACTOR } from "./liveness.js";

/**
 * The health of a link that nobody measures (`LinkRanking` of `"fixed"`): it is as good as its
 * medium says until nothing came in for 2.5 keepalives, and then it is over. A link that has been
 * quiet for one keepalive is prodded, so that a quiet one and a dead one are told apart.
 */
export const createSilence = (
  deps: LinkHealthDeps,
  answer: (about: number) => void,
): LinkHealth => {
  let heardAt = performance.now();
  let id = 0;
  const everyMs = DEFAULT_KEEPALIVE_MS;
  const beat = setInterval(() => {
    const silent = performance.now() - heardAt;
    if (silent > everyMs * SILENCE_FACTOR) {
      clearInterval(beat);
      return deps.onGone();
    }
    if (silent < everyMs) return;
    id += 1;
    try {
      deps.send(askFrame(id));
    } catch {
      // the link said so itself, which whoever holds it hears
    }
  }, everyMs / 2);
  return {
    sent: () => undefined,
    heard: (frame) => {
      heardAt = performance.now();
      const said = readAlive(frame);
      if (said?.kind === "ask") answer(said.about);
      if (said?.kind === "up") deps.onUp(said.name, said.invitation);
      return said !== undefined;
    },
    lost: () => false,
    use: () => "some",
    answered: () => false,
    failing: () => 0,
    arrives: () => undefined,
    bandwidth: () => undefined,
    untried: () => false,
    distrust: () => undefined,
    check: () => undefined,
    busy: () => void (heardAt = performance.now()),
    close: () => clearInterval(beat),
  };
};
