import { decodeCbor, encodeCbor } from "@syncmesh/wire";

import { KIND } from "./frame-parts.js";

/**
 * Whether one link still answers, and how fast it really is, from the traffic it carries.
 *
 * Whenever something is sent on a link that owes no answer, a tiny question follows it. The answer
 * says three things nothing else does: that what went before it arrived, how long that took, and
 * so how fast the link is. An idle link is asked nothing. A link that never answered one is not
 * judged: the far side may be a build that knows no such question.
 */

const TAG = KIND.alive;
const [ASK, ANSWER, DEAD] = [0, 1, 2] as const;
/** The longest of these frames: a link is named in one. */
const LONGEST = 80;

/** Says over a link that works that another one, by name, does not. */
export const deadFrame = (name: string): Uint8Array => encodeCbor([TAG, DEAD, name]);
/** Asks whether what went before this on the link arrived; {@link arrivedFrame} answers it. */
export const askFrame = (id: number): Uint8Array => encodeCbor([TAG, ASK, id]);
export const arrivedFrame = (id: number): Uint8Array => encodeCbor([TAG, ANSWER, id]);

/** Never sooner than this: a phone's radio and its process both pause for a moment. */
const LEAST_MS = 400;
/** An answer is overdue at this many times what one usually takes. */
const OVERDUE = 3;
/** Below this many bytes an answer times the delay and says nothing of the speed. */
const TELLS_SPEED = 16_000;
/** What was measured is measured again after this long, and only while there is something big to send. */
const STALE_MS = 10_000;
/** A frame that would take longer than this at the speed the medium states is not risked on finding out. */
const TRY_MS = 3000;

export interface LinkHealth {
  /** Something of this size was handed to the link. */
  readonly sent: (bytes: number) => void;
  /** Reads a frame that arrived; whether it was one of this file's and goes no further. */
  readonly heard: (frame: Uint8Array) => boolean;
  /** It owes an answer that is long overdue. */
  readonly lost: () => boolean;
  /** What it was measured to carry, in bits a second; nothing until enough went over it. */
  readonly bandwidth: () => number | undefined;
  /** Its speed is not known, or not any more, and a frame of this size would soon tell. */
  readonly untried: (bytes: number) => boolean;
  /** The far side hears nothing on it, and said so over another link. */
  readonly distrust: () => void;
  /** Something says it may be ending: it is asked now, and not when the next thing is sent. */
  readonly check: () => void;
  readonly close: () => void;
}

export function createLinkHealth(deps: {
  readonly send: (frame: Uint8Array) => void;
  /** What the medium says of itself: where to begin, before anything was measured. */
  readonly said: () => number;
  /** How long an answer takes, in milliseconds, where the medium says. */
  readonly delay?: number | undefined;
  readonly onLost: () => void;
  /** The far side said a link does not reach it. */
  readonly onDead: (name: string) => void;
}): LinkHealth {
  let delay = deps.delay ?? 100;
  let speed: number | undefined;
  let measuredAt = -Infinity;
  let answered = false;
  let lost = false;
  let closed = false;
  /** Bytes handed over since the last question left. */
  let since = 0;
  let asked: { readonly id: number; readonly at: number; readonly bytes: number } | undefined;
  let id = 0;
  let turns = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = LEAST_MS;
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(overdue, wait);
  };

  const say = (frame: Uint8Array): void => {
    try {
      deps.send(frame);
    } catch {
      // the link said so itself, which whoever holds it hears
    }
  };
  const ask = (): void => {
    if (closed) return;
    id += 1;
    asked = { id, at: performance.now(), bytes: since };
    since = 0;
    const usual = delay + (asked.bytes * 8000) / (speed ?? deps.said());
    // a link already taken for lost is asked again, less and less often
    wait = lost ? Math.min(30_000, 1000 * 2 ** turns) : Math.max(LEAST_MS, OVERDUE * usual);
    arm();
    say(askFrame(id));
  };
  function overdue(): void {
    if (!answered || closed) return (asked = undefined);
    turns += 1;
    const first = !lost;
    lost = true;
    if (first) deps.onLost();
    ask();
  }

  return {
    sent: (bytes) => {
      since += bytes;
      if (asked === undefined) ask();
    },
    heard: (frame) => {
      if (frame[1] !== TAG || frame.length > LONGEST) {
        // an answer waits its turn behind whatever else the far side is sending: while that
        // still comes in, the link is busy and not dead
        if (asked !== undefined && !lost) arm();
        return false;
      }
      const parts = decodeCbor(frame).unwrapOr(undefined);
      if (!Array.isArray(parts)) return false;
      const [, kind, about] = parts;
      if (kind === ASK) say(arrivedFrame(Number(about)));
      if (kind === DEAD) deps.onDead(String(about));
      if (kind !== ANSWER || asked === undefined || about !== asked.id) return true;
      const took = performance.now() - asked.at;
      if (asked.bytes >= TELLS_SPEED) {
        const seen = (asked.bytes * 8000) / Math.max(1, took - delay, took / 4);
        measuredAt = performance.now();
        speed = speed === undefined ? seen : 0.7 * speed + 0.3 * seen;
      } else delay = answered ? 0.8 * delay + 0.2 * took : took;
      [answered, lost, turns] = [true, false, 0];
      asked = undefined;
      clearTimeout(timer);
      if (since > 0) ask();
      return true;
    },
    lost: () => lost,
    distrust: () => {
      if (lost || closed) return;
      lost = true;
      ask();
    },
    bandwidth: () => speed,
    untried: (bytes) =>
      !lost &&
      bytes >= TELLS_SPEED &&
      asked === undefined &&
      performance.now() - measuredAt > STALE_MS &&
      (bytes * 8000) / (speed ?? deps.said()) < TRY_MS,
    check: () => {
      if (asked === undefined) ask();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
    },
  };
}
