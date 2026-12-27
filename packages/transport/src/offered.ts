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
const LONGEST_MS = 10_000;
/** Longer than usual by so much, on a link that is slow or a device that is busy. */
const OVERDUE = 4;
/** How long two copies that go on changing are not compared again. */
const COMPARE_MS = 30_000;

interface Sent {
  readonly event: SyncEvent;
  readonly bytes: number;
  readonly at: number;
}

/** What is to be done about a position that was said. */
interface Said {
  /** The far side is to be told again what it lacks. */
  readonly again: boolean;
  /** Which of its positions this is, where this device says in turn what its copy looks like. */
  readonly answers?: number;
}

/** So much is under way at first, and never less nor more than these. */
const [FIRST_BYTES, LEAST_BYTES, MOST_BYTES] = [16_384, 8192, 1 << 20];
/** What is under way is to be there within this. */
const UNDER_WAY_MS = 800;
/** So many events at most: what a far side holds back behind a gap has a limit too. */
const MOST_EVENTS = 400;

/**
 * What left on this session and was not confirmed yet.
 *
 * The far side says where it stands after each thing it takes in, and at that moment more is on
 * its way to it. Sending all of that again each time costs a burst of `n` events `n²/2`. So an
 * event leaves once, and again when confirmations stop coming or the far side asks.
 *
 * No more is under way than the links carry in a moment. What was written meanwhile, a link that is
 * lost and a better one that comes up then wait for that moment, and not for all there is to send.
 */
export function createOffered(again: (said: CursorsFrame) => void) {
  let last: { readonly frame: CursorsFrame; readonly at: string } | undefined;
  const out = new Map<EventId, Sent>();
  let flying = 0;
  let room = FIRST_BYTES;
  /** What was confirmed since a whole `room` of it last was, and when that began. */
  let [confirmed, since] = [0, 0];
  let comparedAt = -Infinity;
  let heard = 0;
  let wait = QUIET_MS;
  /** How long it usually takes until something is confirmed. */
  let usual = 0;
  const patience = (): number => Math.min(LONGEST_MS, Math.max(QUIET_MS, OVERDUE * usual));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = (): void => {
    out.clear();
    [flying, confirmed, since] = [0, 0, performance.now()];
  };
  const arm = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (out.size === 0) return;
    timer = setTimeout(() => {
      wait = Math.min(LONGEST_MS, wait * 2);
      room = Math.max(LEAST_BYTES, room / 2);
      clear();
      if (last !== undefined) again(last.frame);
    }, wait);
  };
  const forget = (): void => {
    clear();
    arm();
  };
  /** Follows the links: as much is under way as they were just seen to carry in that moment. */
  const measured = (bytes: number): void => {
    confirmed += bytes;
    if (confirmed < room) return;
    const took = Math.max(1, performance.now() - since);
    const carried = (confirmed * UNDER_WAY_MS) / took;
    room = Math.min(MOST_BYTES, Math.max(LEAST_BYTES, room / 2, Math.min(room * 2, carried)));
    [confirmed, since] = [0, performance.now()];
  };
  return {
    /**
     * The far side said where it stands. The same position said again is a question, and not
     * progress; unless it says how far it `moved`, which is never one. In a crowd the same note
     * comes over several links, and each time but the first it did not move at all.
     *
     * @returns whether it is to be told `again` what it lacks; and to a question, and else only once
     *   in a while, which of its positions this is, where this device says in turn what its copy
     *   looks like. In the middle of a burst the two are never at the same place, and a comparison
     *   says nothing.
     */
    heard: (frame: CursorsFrame, moved = false): Said => {
      heard += 1;
      const at = JSON.stringify([[...frame.cursors], [...(frame.ahead ?? [])]]);
      const question =
        last === undefined || (!moved && (last.at === at || isBehind(frame, last.frame)));
      if (question) forget();
      last = { frame, at };
      const now = performance.now();
      if (!question && now - comparedAt < COMPARE_MS) return { again: false };
      comparedAt = now;
      return { again: question, answers: heard };
    },
    /** Everybody the far side has named. */
    named: (): Iterable<PeerId> => last?.frame.cursors.keys() ?? [],
    sent: (event: SyncEvent, bytes: number): void => {
      if (out.size === 0) [confirmed, since] = [0, performance.now()];
      flying += bytes - (out.get(event.id)?.bytes ?? 0);
      out.set(event.id, { at: performance.now(), bytes, event });
      if (timer === undefined) arm();
    },
    /**
     * A link is at work on a part of a frame. What is under way is not overdue while it is: sent again
     * now, it would wait behind itself, and a large frame over a slow link would never get there.
     */
    busy: (): void => {
      if (out.size > 0) arm();
    },
    /** Whether it is on its way there. */
    isUnderWay: (id: EventId): boolean => out.has(id),
    /** Whether there is room for more, and for a good part of what there may be at once. */
    hasRoom: (): boolean => flying < room && out.size < MOST_EVENTS,
    isHalfEmpty: (): boolean => flying <= room / 2 && out.size <= MOST_EVENTS / 2,
    /** Where it stands after it moved; nothing where it never said from where. */
    moved: ({ cursors, ahead }: MovedFrame): CursorsFrame | undefined => {
      if (last === undefined) return undefined;
      const now = new Map(last.frame.cursors);
      for (const [author, seq] of cursors) if ((now.get(author) ?? 0) < seq) now.set(author, seq);
      return {
        ...last.frame,
        cursors: now,
        ...((ahead ?? last.frame.ahead) && { ahead: ahead ?? last.frame.ahead }),
      };
    },
    /** It is this far: what it took in is on its way no more. */
    arrived: ({ cursors, ahead }: Pick<CursorsFrame, "cursors" | "ahead">): void => {
      let there = 0;
      let took = 0;
      const now = performance.now();
      for (const [id, { at, event, bytes }] of out) {
        const { peerId, seqNum } = event;
        if (seqNum > (cursors.get(peerId) ?? 0) && ahead?.get(peerId)?.includes(seqNum) !== true)
          continue;
        out.delete(id);
        there += bytes;
        took = Math.max(took, now - at);
      }
      if (there === 0) return;
      flying -= there;
      measured(there);
      usual = 0.7 * usual + 0.3 * took;
      wait = patience();
      arm();
    },
    /**
     * What was under way may be lost, with the link it was on: it goes again, a little at first,
     * since the link there is now may carry far less.
     */
    startOver: (): void => {
      [room, usual, wait] = [FIRST_BYTES, 0, QUIET_MS];
      forget();
    },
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
