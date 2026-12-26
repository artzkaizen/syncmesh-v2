import type { StoredEvent } from "@syncmesh/engine";
import type { EventId, PeerId, SyncEvent } from "@syncmesh/kernel";

import type { CursorsFrame } from "./frame.js";
import type { MovedFrame } from "./moved.js";

import { createPace } from "./pace.js";

/** Whether a position is before another in anything: whoever says so asks to be told again. */
const isBehind = (now: CursorsFrame, before: CursorsFrame): boolean =>
  [...before.cursors].some(([author, seq]) => (now.cursors.get(author) ?? 0) < seq);

/** In a burst it is said this often how far this device is, and not after each note. */
const TELL_MS = 50;
/** Nothing was confirmed for this long, so what was sent is taken for lost. */
const QUIET_MS = 2000;
const LONGEST_MS = 30_000;
/** How long two copies that go on changing are not compared again. */
const COMPARE_MS = 30_000;

/**
 * What left on this session and was not confirmed yet.
 *
 * The far side says where it stands after each thing it takes in, and at that moment more is on
 * its way to it. Sending all of that again each time costs a burst of `n` events `n²/2`. So an
 * event leaves once, and again when confirmations stop coming or the far side asks.
 */
export function createOffered(again: (said: CursorsFrame) => void) {
  let last: { readonly frame: CursorsFrame; readonly at: string } | undefined;
  const out = new Map<EventId, SyncEvent>();
  let comparedAt = -Infinity;
  let heard = 0;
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
    /**
     * The far side said where it stands. The same position said again is a question, and not
     * progress; unless it says how far it `moved`, which is never one. In a crowd the same note
     * comes over several links, and each time but the first it did not move at all.
     *
     * @returns which of its positions this is, where this device says in turn what its copy looks
     *   like: to a question, and else only once in a while. In the middle of a burst the two are never at the same place, and a
     *   comparison says nothing.
     */
    heard: (frame: CursorsFrame, moved = false): number | undefined => {
      heard += 1;
      const at = JSON.stringify([[...frame.cursors], [...(frame.ahead ?? [])]]);
      const question =
        last === undefined || (!moved && (last.at === at || isBehind(frame, last.frame)));
      if (question) forget();
      last = { frame, at };
      const now = performance.now();
      if (!question && now - comparedAt < COMPARE_MS) return undefined;
      comparedAt = now;
      return heard;
    },
    /** Everybody the far side has named. */
    named: (): Iterable<PeerId> => last?.frame.cursors.keys() ?? [],
    sent: (event: SyncEvent): void => {
      out.set(event.id, event);
      if (timer === undefined) arm();
    },
    /** Where it stands after it moved; nothing where it never said from where. */
    moved: ({ cursors, ahead }: MovedFrame): CursorsFrame | undefined => {
      if (last === undefined) return undefined;
      const now = new Map(last.frame.cursors);
      for (const [author, seq] of cursors) if ((now.get(author) ?? 0) < seq) now.set(author, seq);
      return { ...last.frame, cursors: now, ahead };
    },
    /** It is this far: what it took in is on its way no more. It did not ask for the rest. */
    arrived: ({ cursors, ahead }: Pick<CursorsFrame, "cursors" | "ahead">): void => {
      let moved = false;
      for (const [id, { peerId, seqNum }] of out)
        if (seqNum <= (cursors.get(peerId) ?? 0) || ahead?.get(peerId)?.includes(seqNum) === true)
          moved = out.delete(id);
      if (!moved) return;
      wait = QUIET_MS;
      arm();
    },
    /** What the far side lacks, without what is on its way there; it just said where it stands. */
    left: (owed: readonly StoredEvent[]): readonly StoredEvent[] => {
      const lacking = new Set(owed.map(({ event }) => event.id));
      let moved = false;
      for (const id of out.keys()) if (!lacking.has(id)) moved = out.delete(id);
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
  /** Says where this device stands, and beside it whatever is handed along. */
  readonly sendCursors: (beside?: () => void) => void;
  readonly vouch: (author: PeerId) => void;
}) {
  /** Came in and not folded yet, the one being folded among them. */
  let waiting = 0;
  let owed = false;
  /** What goes beside the next one. */
  let besides: (() => void)[] = [];
  const pace = createPace(() => {
    const all = besides;
    besides = [];
    deps.sendCursors(() => all.forEach((each) => each()));
  }, TELL_MS);
  const tell = (beside?: () => void): void => {
    if (beside !== undefined) besides.push(beside);
    pace.ask();
  };
  const authors = new Set<PeerId>();
  return {
    takes: (): void => void (waiting += 1),
    took: (author: PeerId): void => void authors.add(author),
    /** What came was here already: the far side has not heard where this device stands. */
    knew: (): void => {
      owed = true;
    },
    /** This device moved on, over this link or another. */
    progressed: (): void => {
      if (waiting > 0) owed = true;
      else tell();
    },
    settled: (): void => {
      waiting -= 1;
      if (waiting > 0) return;
      const vouched = [...authors];
      authors.clear();
      const vouch = (): void => vouched.forEach((author) => deps.vouch(author));
      if (owed) tell(vouch);
      else vouch();
      owed = false;
    },
    flush: pace.flush,
    close: pace.close,
  };
}
