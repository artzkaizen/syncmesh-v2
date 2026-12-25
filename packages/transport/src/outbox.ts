import type { FrameClass } from "./frame-parts.js";

import { MOST_BUNDLED_BYTES, bundleFrame, bundles } from "./bundle.js";
import { KIND } from "./frame-parts.js";

/**
 * The sending order of one session. Frames offered within the same turn leave in **tag order**
 * rather than in the order they were written: grants before cursors, cursors before events,
 * events before the snapshot pages of a catch-up (RFC-0012 "interactive vs bulk").
 *
 * The tag *is* the class. There is no second enum to keep in step with `KIND`, and no per-call
 * priority argument a call site could get wrong — a frame's class is the thing it already is.
 *
 * **This changes when a frame is sent, never whether.** Nothing here drops, coalesces or
 * reorders within a class: a frame that was offered is delivered, and two frames of one class
 * leave in the order they arrived. That last part is load-bearing twice over — the gap rule
 * needs an author's events in sequence, and the join exchange needs its manifest ahead of the
 * pages it names.
 *
 * Presence looks like the exception and is not. Conflation is real (D16, RFC-0012 §2) but it is
 * per `(topic, instance, peer)`, and a frame here is opaque bytes with no topic to read: two
 * pending presence frames are usually two different topics, and dropping one because another
 * arrived would lose a live value nothing supersedes. So the outbox orders presence and keeps
 * it, and conflation stays where the topic is known — `createPresenceStore`, and a link's
 * `sendLatest`, which is handed the frame's slot rather than guessing one. What presence does
 * get here is its place in the order: after the events, which is the class that yields under load.
 *
 * What it buys, once a link can be busy enough to have a queue at all: a live event does
 * not wait behind a snapshot transfer, and a grant that would stop the far side quarantining
 * overtakes the events it authorises.
 */

/** One frame waiting, with the label its failure would be reported under. */
interface Pending {
  readonly what: string;
  readonly frame: Uint8Array;
  readonly slot: string | undefined;
}

export interface Outbox {
  /**
   * Offers one frame under its own tag; it leaves at the next drain, ahead of higher tags. A
   * `slot` travels with it to `deliver`, for a link that keeps only the newest frame per slot.
   */
  readonly send: (cls: FrameClass, what: string, frame: Uint8Array, slot?: string) => void;
  /** Everything waiting goes now. The caller's way of flushing before a close or a test. */
  readonly drain: () => void;
}

/**
 * One outbox per link. `deliver` is the only thing that touches the medium, and it is handed
 * the class so a caller can decide what a failed send of *that* class means — a lost event is
 * an error worth reporting, a lost presence value is the correct outcome on a full radio.
 */
export interface OutboxOptions {
  /** Runs the drain a moment later; a microtask, but in a test. */
  readonly schedule?: (drain: () => void) => void;
  /** Whether the far side reads frames that were put together (`bundle.ts`). */
  readonly together?: () => boolean;
}

/** This many events one after the other are many, and the next ones wait a moment for more. */
const MANY = 8;
const GATHER_MS = 15;

export function createOutbox(
  deliver: (cls: FrameClass, what: string, frame: Uint8Array, slot: string | undefined) => void,
  { together = () => false, schedule = queueMicrotask }: OutboxOptions = {},
): Outbox {
  const waiting = new Map<FrameClass, Pending[]>();
  let scheduled = false;
  let draining = false;
  /** When events left lately, the last few of them. */
  let left: number[] = [];
  let later: ReturnType<typeof setTimeout> | undefined;

  const lowest = (): FrameClass | undefined => {
    let best: FrameClass | undefined;
    for (const [cls, queue] of waiting)
      if (queue.length > 0 && (best === undefined || cls < best)) best = cls;
    return best;
  };
  /** The next frames that may leave as one, in the order they would leave alone. */
  const gather = (cls: FrameClass): readonly [FrameClass, Pending][] => {
    const taken: [FrameClass, Pending][] = [];
    let bytes = 0;
    for (let at: FrameClass | undefined = cls; at !== undefined; at = lowest()) {
      const [next] = waiting.get(at) ?? [];
      if (next === undefined) break;
      const fits = bundles(at) && bytes + next.frame.length <= MOST_BUNDLED_BYTES;
      if (taken.length > 0 && !fits) break;
      waiting.get(at)?.shift();
      taken.push([at, next]);
      bytes += next.frame.length;
      // one at a time where they go alone: what is offered meanwhile may be due before the next
      if (!fits || !together()) break;
    }
    return taken;
  };

  const drain = (): void => {
    scheduled = false;
    clearTimeout(later);
    // a send from inside `deliver` joins the queue this loop is already walking, rather than
    // starting a second one that would interleave with it
    if (draining) return;
    draining = true;
    try {
      for (let cls = lowest(); cls !== undefined; cls = lowest()) {
        const taken = gather(cls);
        if (cls === KIND.event) left = [...left, performance.now()].slice(-MANY);
        const [first] = taken;
        if (first === undefined) continue;
        const [as, { what, frame, slot }] = first;
        if (taken.length === 1) deliver(as, what, frame, slot);
        else deliver(as, what, bundleFrame(taken.map(([, each]) => each.frame)), undefined);
      }
    } finally {
      draining = false;
    }
  };

  return {
    send: (cls, what, frame, slot) => {
      const queue = waiting.get(cls) ?? [];
      queue.push({ what, frame, slot });
      waiting.set(cls, queue);
      if (draining || scheduled) return;
      scheduled = true;
      // one goes at once, and so does what is no event; in the middle of many, the next go together
      const many = left.length === MANY && performance.now() - (left[0] ?? 0) < GATHER_MS * MANY;
      if (cls === KIND.event && many && together()) later = setTimeout(drain, GATHER_MS);
      else schedule(drain);
    },
    drain,
  };
}
