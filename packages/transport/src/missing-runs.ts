import type { Engine } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { createPace } from "./pace.js";

/** What was asked of one peer comes within this, or the next one that has it is asked. */
const COMES_WITHIN_MS = 1000;

/** In a burst one question asks for all that was mentioned within this. */
const GATHER_MS = 25;

interface Asked {
  readonly seq: SeqNum;
  readonly at: number;
}
/** What each device is waiting for, over all of its links: author by author, how far and since when. */
const waiting = new WeakMap<object, Map<PeerId, Asked>>();

/**
 * Asks for what a peer has and this device lacks.
 *
 * In a crowd every neighbour mentions the same note within a moment. The first one is asked, and
 * the others only if it does not come: so a note arrives once and not from everybody.
 */
export const createMissing = (
  engine: Engine,
  self: PeerId,
  /**
   * Says where this device stands: `asks`, only how far it came, and has the peer send what comes
   * after; and else all of it, which has everything sent again that did not arrive.
   */
  ask: (how?: "asks") => void,
) => {
  const asked = waiting.get(engine) ?? new Map<PeerId, Asked>();
  waiting.set(engine, asked);
  let requested: ReadonlyMap<PeerId, SeqNum> = new Map();
  let latest: ReadonlyMap<PeerId, SeqNum> = new Map();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const asking = createPace(() => ask("asks"), GATHER_MS);

  const lacking = (): Map<PeerId, SeqNum> => {
    const ours = engine.coverage().synced;
    const missing = new Map<PeerId, SeqNum>();
    for (const [author, seq] of latest)
      if (author !== self && (ours.get(author) ?? 0) < seq) missing.set(author, seq);
    return missing;
  };
  /**
   * Once for each run: two devices below each other's trim floors can otherwise echo the same
   * cursors until timers stop running. Resync still asks unconditionally.
   */
  const insist = (): void => {
    timer = undefined;
    const missing = lacking();
    const changed = [...missing].some(([author, seq]) => requested.get(author) !== seq);
    requested = missing;
    if (changed) ask();
  };
  return {
    /** The peer said where it stands; `moving`, it said so while more may be under way. */
    heard: (theirs: ReadonlyMap<PeerId, SeqNum>, moving: boolean): void => {
      latest = theirs;
      if (!moving) {
        clearTimeout(timer);
        return insist();
      }
      const at = performance.now();
      const missing = lacking();
      if (missing.size === 0) return;
      timer ??= setTimeout(insist, COMES_WITHIN_MS);
      const unasked = [...missing].filter(([author, seq]) => {
        const before = asked.get(author);
        return before === undefined || before.seq < seq || at - before.at > COMES_WITHIN_MS;
      });
      if (unasked.length === 0) return;
      for (const [author, seq] of unasked) asked.set(author, { at, seq });
      asking.ask();
    },
    flush: asking.flush,
    close: (): void => {
      clearTimeout(timer);
      asking.close();
    },
  };
};
