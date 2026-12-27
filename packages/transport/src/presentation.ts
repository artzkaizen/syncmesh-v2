import { Temporal, durationMs } from "@syncmesh/temporal";

import type { FrameLink } from "./link.js";

/**
 * How long a door that refused a peer waits for it to present its own grant before the link
 * closes.
 *
 * **A grant reaches a device only over a link its door admitted, so a door that has never heard
 * of a peer could never hear of it from that peer.** Grants travel first in every session, but
 * only once the bridge is attached, which is after the door said yes. A device granted mid-run
 * whose only neighbours are radio-only devices that do not hold its grant was refused by each of
 * them, every time, for good — nothing else in reach could introduce it (chaos soak, `--grants
 * fault`, seed 9). So each end sends its own grant, sealed, as the first frame of a proven link,
 * and a door that refused looks at what arrived before deciding: a grant for the proven peer that
 * verifies under this device's issuer is registered, and the door is asked again. A grant is
 * self-authenticating, so taking one from a peer the door has not admitted trusts nothing the
 * door would not; a stranger's grant does not verify and is refused at once.
 */
export const PRESENTATION_WAIT = Temporal.Duration.from({ seconds: 1 });

/** For so long at most is the wait for a grant begun again while parts of a frame still come in. */
const MOST_MS = 10_000;

/**
 * Runs `over` once nothing came for {@link PRESENTATION_WAIT} and `extra` milliseconds. While parts of a frame still come in, which
 * may be the grant a door waits for, the wait begins again, for ten seconds at most: on a slow radio
 * a grant is not there within a second, and a door that closed then closed again on the next link.
 */
export const waitForGrant = (link: FrameLink, extra: number, over: () => void) => {
  const [began, wait] = [performance.now(), durationMs(PRESENTATION_WAIT) + extra];
  let timer = setTimeout(over, wait);
  const offBusy = link.onBusy?.(() => {
    if (performance.now() - began > MOST_MS) return;
    clearTimeout(timer);
    timer = setTimeout(over, wait);
  });
  return {
    stop: (): void => {
      clearTimeout(timer);
      offBusy?.();
    },
  };
};
