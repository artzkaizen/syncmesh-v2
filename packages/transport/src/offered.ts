import type { StoredEvent } from "@syncmesh/engine";
import type { EventId, PeerId } from "@syncmesh/kernel";

import type { CursorsFrame } from "./frame.js";

/** Nothing was confirmed for this long, so what was sent is taken for lost. */
const QUIET_MS = 2000;
const LONGEST_MS = 30_000;

/**
 * What left on this session and was not confirmed yet.
 *
 * The far side says where it stands after each thing it takes in, and at that moment more is on
 * its way to it. Sending all of that again each time costs a burst of `n` events `n²/2`. So an
 * event leaves once, and again when confirmations stop coming or the far side asks.
 */
export function createOffered(again: (said: CursorsFrame) => void) {
  let last: { readonly frame: CursorsFrame; readonly at: string } | undefined;
  const out = new Set<EventId>();
  let wait = QUIET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (out.size === 0) return;
    timer = setTimeout(() => {
      wait = Math.min(LONGEST_MS, wait * 2);
      out.clear();
      if (last !== undefined) again(last.frame);
    }, wait);
  };
  const forget = (): void => {
    out.clear();
    arm();
  };
  return {
    /** The far side said where it stands. The same position said again is a question, and not progress. */
    heard: (frame: CursorsFrame): void => {
      const at = JSON.stringify([[...frame.cursors], [...(frame.ahead ?? [])]]);
      if (last?.at === at) forget();
      last = { frame, at };
    },
    sent: (id: EventId): void => {
      out.add(id);
      if (timer === undefined) arm();
    },
    /** What the far side lacks, without what is on its way there; it just said where it stands. */
    left: (owed: readonly StoredEvent[]): readonly StoredEvent[] => {
      const lacking = new Set(owed.map(({ event }) => event.id));
      let moved = false;
      for (const id of out) if (!lacking.has(id)) moved = out.delete(id);
      if (moved) wait = QUIET_MS;
      if (moved || out.size === 0) arm();
      return owed.filter(({ event }) => !out.has(event.id));
    },
    /** Everything it lacks goes again: it asked, or the link it was on is gone. */
    forget,
    close: (): void => clearTimeout(timer),
  };
}

/**
 * One confirmation for all the events that came in together: it leaves after the last of them is
 * taken in, and says as much as one after each would.
 */
export function createConfirming(deps: {
  readonly sendCursors: () => void;
  readonly vouch: (author: PeerId) => void;
}) {
  /** Came in and not folded yet, the one being folded among them. */
  let waiting = 0;
  let owed = false;
  const authors = new Set<PeerId>();
  return {
    takes: (): void => void (waiting += 1),
    took: (author: PeerId): void => void authors.add(author),
    /** This device moved on, over this link or another. */
    progressed: (): void => {
      if (waiting > 1) owed = true;
      else deps.sendCursors();
    },
    settled: (): void => {
      waiting -= 1;
      if (waiting > 0) return;
      for (const author of authors) deps.vouch(author);
      authors.clear();
      if (owed) deps.sendCursors();
      owed = false;
    },
  };
}
