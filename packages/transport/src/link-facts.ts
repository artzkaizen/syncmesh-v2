import { createHub } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";

import type { LinkSays } from "./upgrade.js";

/**
 * What the device says of one link. Pass on what the radio reports, each time it reports it, and
 * leave out what it does not: a link that says nothing is measured.
 */
export interface LinkFacts {
  /** Bits a second. Only where measuring begins. */
  readonly capacity?: number;
  /** Milliseconds until an answer. Only where measuring begins. */
  readonly delay?: number;
  /** Signal strength in dBm, as the radio reads it. A falling one has the link checked early. */
  readonly signal?: number;
  /** The most bytes one packet holds. 1,200 where nothing is said. */
  readonly packetBytes?: number;
  /** Each byte costs somebody money: used only while no free link reaches the device. */
  readonly metered?: boolean;
  /** It carries nothing for now. */
  readonly suspended?: boolean;
}

/** Where a link begins before it was measured or said anything. */
const [FIRST_SPEED, FIRST_PACKET] = [1_000_000, 1200];
/** A signal this many decibels under its best is a link that may be ending. */
const WEAKER = 10;

/** What a medium said of one link so far, in the words the session reads. */
export const linkFacts = () => {
  const weak = createHub<void>();
  let facts: LinkFacts = {};
  let [signal, best]: [number | undefined, number] = [undefined, -Infinity];
  const says: LinkSays = {
    route: () => ({
      direct: true,
      bandwidthBps: facts.capacity ?? FIRST_SPEED,
      ...omitUndefined({
        delayMs: facts.delay,
        metered: facts.metered,
        suspended: facts.suspended,
      }),
    }),
    onWeak: (listener) => weak.subscribe(listener),
  };
  return {
    says,
    packetBytes: () => facts.packetBytes ?? FIRST_PACKET,
    report: (said: LinkFacts): void => {
      facts = { ...facts, ...said };
      if (said.signal === undefined) return;
      // one reading is off by several decibels with nobody moving, so it is their average that tells
      signal = signal === undefined ? said.signal : 0.9 * signal + 0.1 * said.signal;
      best = Math.max(best, signal);
      if (signal > best - WEAKER) return;
      best = signal;
      weak.emit();
    },
  };
};
