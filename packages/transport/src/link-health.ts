import { Result } from "@syncmesh/result";
import { decodeCbor, encodeCbor, isSafeNonNegative } from "@syncmesh/wire";

import { createArrival, createTurn } from "./arrival.js";
import { unbundled } from "./bundle.js";
import { KIND, frameClass } from "./frame-parts.js";
import { createQuestions, type Question } from "./questions.js";
import { createTally } from "./tally.js";

/**
 * Whether one link still answers, and how fast it really is, from the traffic it carries.
 *
 * After something is sent a tiny question may follow it. The answer says three things nothing else
 * does: that what went before it arrived, how long that took, and so how fast the link is. Where
 * the far side says what it holds soon after, that is the answer, and nothing is asked.
 *
 * A quiet link is asked less and less often, down to once in five minutes: a radio that is woken
 * every few seconds to hear that nothing happened costs a battery for nothing.
 */

const TAG = KIND.alive;
const [ASK, ANSWER, DEAD, UP] = [0, 1, 2, 3] as const;
/** The longest of these frames: one may carry what it takes to join a network. */
const LONGEST = 600;

/** Says over a link that works that another one, by name, does not. */
export const deadFrame = (name: string): Uint8Array => encodeCbor([TAG, DEAD, name]);
/** Asks whether what went before this on the link arrived; {@link arrivedFrame} answers it. */
export const askFrame = (id: number): Uint8Array => encodeCbor([TAG, ASK, id]);
/** Answers it, with how many frames came in on the link so far. */
export const arrivedFrame = (id: number, frames?: number): Uint8Array =>
  encodeCbor(frames === undefined ? [TAG, ANSWER, id] : [TAG, ANSWER, id, frames]);
/** Asks the far side to switch a radio on, by name, and hands it what it needs to join. */
export const upFrame = (name: string, invitation?: Uint8Array): Uint8Array =>
  encodeCbor(invitation === undefined ? [TAG, UP, name] : [TAG, UP, name, invitation]);

type Alive =
  | { readonly kind: "ask"; readonly about: number }
  | { readonly kind: "answer"; readonly about: number; readonly frames: number | undefined }
  | { readonly kind: "dead"; readonly name: string }
  | { readonly kind: "up"; readonly name: string; readonly invitation?: Uint8Array };

/** Reads one of these frames; nothing where it is any other. */
export const readAlive = (frame: Uint8Array): Alive | undefined => {
  if (frame[1] !== TAG || frame.length > LONGEST) return undefined;
  const parts = decodeCbor(frame).unwrapOr(undefined);
  if (!Array.isArray(parts)) return undefined;
  const [, kind, about, extra] = parts;
  if (kind === ASK) return { kind: "ask", about: Number(about) };
  if (kind === ANSWER)
    return {
      kind: "answer",
      about: Number(about),
      frames: isSafeNonNegative(extra) ? extra : undefined,
    };
  if (kind === DEAD) return { kind: "dead", name: String(about) };
  if (kind !== UP) return undefined;
  const up = { kind: "up", name: String(about) } as const;
  return extra instanceof Uint8Array ? { ...up, invitation: extra } : up;
};

/** Never sooner than this: a phone's radio and its process both pause for a moment. */
const LEAST_MS = 400;
/** An answer is overdue at this many times what one usually takes. */
const OVERDUE = 3;
/** How long a question waits for the far side to say by itself that something arrived. */
const PAUSE_MS = 250;
/** A frame larger than this may still be under way when a question behind it is answered. */
const SMALL = 4096;
/** Below this many bytes an answer times the delay and says nothing of the speed. */
const TELLS_SPEED = 16_000;
/** What was measured is measured again after this long, and only while there is something big to send. */
const STALE_MS = 10_000;
/** A link that is used, and is not the only one, is asked this often how long it takes. */
const CHECK_MS = 1000;
/** A frame that would take longer than this at the speed the medium states is not risked on finding out. */
const TRY_MS = 3000;
/** A quiet link is asked after this long, then after twice as long each time, at most the last. */
export const FIRST_QUIET_MS = 5000;
const MOST_QUIET_MS = 300_000;
/** Nothing at all came back for this long after a question: the link is over. */
const GONE_MS = 7500;

export interface LinkHealth {
  /** This was handed to the link. */
  readonly sent: (frame: Uint8Array) => void;
  /** Reads a frame that arrived; whether it was one of this file's and goes no further. */
  readonly heard: (frame: Uint8Array) => boolean;
  /** It owes an answer that is long overdue. */
  readonly lost: () => boolean;
  /**
   * Whether whoever is reached over it alone is reached at all: not where it is lost, or so slow that
   * nothing arrives in time; `unknown` until it answered for the first time.
   */
  readonly use: () => "some" | "none" | "unknown";
  /** Whether the far side ever answered on it. */
  readonly answered: () => boolean;
  /** The share of what went over it lately that did not arrive, or not in time: 0 to 1. */
  readonly failing: () => number;
  /**
   * What it was measured to carry, in bits a second, less what fails; nothing until enough went
   * over it to tell.
   */
  readonly bandwidth: () => number | undefined;
  /**
   * How long something small takes over it now, there and back, in milliseconds; nothing until a
   * question was answered.
   */
  readonly arrives: () => number | undefined;
  /** Its speed is not known, or not any more, and a frame of this size would soon tell. */
  readonly untried: (bytes: number) => boolean;
  /** The far side hears nothing on it, and said so over another link. */
  readonly distrust: () => void;
  /** Something says it may be ending: it is asked now, and not when the next thing is sent. */
  readonly check: () => void;
  /**
   * Part of a frame came in or was taken, and not the whole of it yet: the link is at work. An answer
   * that waits behind such a frame is not overdue, and says nothing of how long a small one takes.
   */
  readonly busy: () => void;
  readonly close: () => void;
}

export interface LinkHealthDeps {
  readonly send: (frame: Uint8Array) => void;
  /** What the medium says of itself: where to begin, before anything was measured. */
  readonly said: () => number;
  /** How long an answer takes, in milliseconds, where the medium says. */
  readonly delay?: number | undefined;
  /** Whether the peer can be reached another way: how fast this link is matters only then. */
  readonly hasRival?: () => boolean;
  /** Whether the peer answered such a question on another link, and so knows it. */
  readonly knows?: () => boolean;
  readonly onLost: () => void;
  /** It is of no use any more, or is ({@link LinkHealth.use}). */
  readonly onUse?: () => void;
  /** Nothing comes back at all: whoever holds the link may let go of it. */
  readonly onGone: () => void;
  /** Fewer frames came in over there than were sent here: something was lost, and the link is well. */
  readonly onMissed: () => void;
  /** The far side said a link does not reach it. */
  readonly onDead: (name: string) => void;
  /** The far side asks for a radio to be switched on. */
  readonly onUp: (name: string, invitation?: Uint8Array) => void;
  /** Quiet for this long, it is asked for the first time. {@link FIRST_QUIET_MS} but in a test. */
  readonly quietMs?: number | undefined;
}

/** What says by itself that the far side has something: where it stands, or that it holds a run. */
const SAYS_ARRIVED = new Set<number | undefined>([
  KIND.cursors,
  KIND.moved,
  KIND.receipt,
  KIND.digest,
]);
/**
 * Worth no question of their own: a comparison says the same and more the next time, and where this
 * device stands is asked for again by whoever waits to hear it.
 */
const UNASKED = SAYS_ARRIVED;
const kinds = (frame: Uint8Array) => unbundled(frame).map(frameClass);

/** Whether a frame of this size would soon tell how fast a link is, whose speed was last measured then. */
const tells = (bytes: number, measuredAt: number, bitsPerSecond: number): boolean =>
  bytes >= TELLS_SPEED &&
  performance.now() - measuredAt > STALE_MS &&
  (bytes * 8000) / bitsPerSecond < TRY_MS;

/** Puts a frame on a link that may refuse it: the link said so itself, which whoever holds it hears. */
const saying =
  (send: (frame: Uint8Array) => void) =>
  (frame: Uint8Array): void =>
    void Result.try(() => send(frame));

export function createLinkHealth(deps: LinkHealthDeps): LinkHealth {
  const first = deps.quietMs ?? FIRST_QUIET_MS;
  const arrival = createArrival(deps.delay ?? 100, () => deps.knows?.() === true);
  let speed: number | undefined;
  /** `isBusy`: part of a frame came in while the open question waited. */
  let [answered, lost, closed, isBusy] = [false, false, false, false];
  let [measuredAt, checkedAt] = [-Infinity, -Infinity];
  const tally = createTally(deps.onMissed);
  /** Bytes handed over since the last question left. */
  let since = 0;
  let asked: Question | undefined;
  /** When the question left that nothing at all came back after. */
  let silentSince: number | undefined;
  const questions = createQuestions();
  let [turns, wait, quiet] = [0, LEAST_MS, first];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** What asks next: a moment after something was sent, or long after nothing was. */
  let next: ReturnType<typeof setTimeout> | undefined;

  const say = saying(deps.send);
  const use = (): ReturnType<LinkHealth["use"]> =>
    lost || arrival.crawls(asked?.at) ? "none" : answered ? "some" : "unknown";
  const judge = createTurn(use, deps.onUse);
  const later = (ms: number): void => {
    clearTimeout(next);
    if (!closed) next = setTimeout(ask, ms);
  };
  /** How long it may be silent yet before it is over. */
  const goneIn = (): number =>
    (silentSince ?? performance.now()) + GONE_MS * (first / FIRST_QUIET_MS) - performance.now();
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(overdue, wait);
  };
  function ask(): void {
    if (closed) return;
    clearTimeout(next);
    [checkedAt, isBusy] = [performance.now(), false];
    asked = questions.ask(checkedAt, since, tally.mark());
    silentSince ??= asked.at;
    since = 0;
    const usual = arrival.usual() + (asked.bytes * 8000) / (speed ?? deps.said());
    // a link already taken for lost is asked again, less and less often
    // and it is over on time, and not when the next question would be due
    wait = lost
      ? Math.min(30_000, 1000 * 2 ** turns, Math.max(1, goneIn()))
      : Math.max(LEAST_MS, OVERDUE * usual);
    arm();
    say(askFrame(asked.id));
  }
  function overdue(): void {
    if (closed) return;
    if (goneIn() <= 0) return deps.onGone();
    turns += 1;
    tally.judged(1);
    // one that never answered is a build that knows no such question, or is not there: the
    // silence tells them apart, or that the same peer answered on another link. A new one that
    // is only slow at first is asked a second time before it is left
    if (!lost && (answered || (turns > 1 && deps.knows?.() === true))) {
      lost = true;
      judge();
      deps.onLost();
    } else judge();
    ask();
  }
  const settled = (): void => {
    [asked, silentSince, turns] = [undefined, undefined, 0];
    clearTimeout(timer);
    if (since > 0) return later(PAUSE_MS);
    later(quiet);
  };
  const answer = (about: number, came: number | undefined): void => {
    // to any question of this wait: on a link that takes longer, the newest was not answered yet
    const to = asked === undefined ? undefined : questions.answered(about);
    if (to === undefined) return;
    if (came === undefined) tally.judged(0);
    else tally.compare(to.sent, came);
    const took = performance.now() - to.at;
    if (to.bytes >= TELLS_SPEED) {
      const seen = (to.bytes * 8000) / Math.max(1, took - arrival.usual(), took / 4);
      measuredAt = performance.now();
      speed = speed === undefined ? seen : 0.7 * speed + 0.3 * seen;
    } else if (!isBusy) arrival.took(took);
    // nothing was sent and all is well: it is left alone for longer
    if (to.bytes === 0) quiet = Math.min(MOST_QUIET_MS, quiet * 2);
    [answered, lost] = [true, false];
    settled();
  };
  /** A frame of the session came in. */
  const traffic = (all: readonly (number | undefined)[]): void => {
    if (all[0] !== KIND.grant) tally.heard();
    quiet = first;
    // an answer waits its turn behind whatever else the far side is sending: while that still
    // comes in, the link is busy and not dead
    if (asked !== undefined) {
      if (lost) return;
      arm();
      // the wait starts again each time, so a question that was lost is said again by itself
      if (questions.isDueAgain(performance.now())) say(askFrame(asked.id));
      return;
    }
    if (since >= TELLS_SPEED || !all.some((kind) => SAYS_ARRIVED.has(kind))) return;
    since = 0;
    later(quiet);
  };
  const wasAsked = (about: number): void => {
    say(arrivedFrame(about, tally.came()));
    if (asked !== undefined || since > 0) return;
    // asked is as good as answered: one question in a while is enough for both ends
    quiet = Math.min(MOST_QUIET_MS, quiet * 2);
    later(quiet * 1.2);
  };
  later(PAUSE_MS);

  return {
    sent: (frame) => {
      const all = kinds(frame);
      since += frame.length;
      // a word about the link itself is no frame of the session: the far side does not count it
      tally.sent(all[0] !== KIND.grant && all[0] !== TAG, frame.length > SMALL);
      quiet = first;
      if (asked !== undefined) return;
      const isDue = deps.hasRival?.() === true && performance.now() - checkedAt > CHECK_MS;
      if (since >= TELLS_SPEED || isDue) return ask();
      if (!all.every((kind) => UNASKED.has(kind))) later(Math.max(PAUSE_MS, 2 * arrival.usual()));
    },
    heard: (frame) => {
      silentSince = asked === undefined ? undefined : performance.now();
      const said = readAlive(frame);
      if (said === undefined) traffic(kinds(frame));
      else if (said.kind === "ask") wasAsked(said.about);
      else if (said.kind === "answer") answer(said.about, said.frames);
      else if (said.kind === "dead") deps.onDead(said.name);
      else deps.onUp(said.name, said.invitation);
      judge();
      return said !== undefined;
    },
    lost: () => lost,
    distrust: () => {
      if (lost || closed) return;
      lost = true;
      judge();
      ask();
    },
    use,
    answered: () => answered,
    failing: tally.failing,
    arrives: () => arrival.expected(asked?.at),
    bandwidth: () =>
      speed === undefined && tally.failing() === 0
        ? undefined
        : (speed ?? deps.said()) * (1 - tally.failing()),
    untried: (bytes) =>
      !lost && asked === undefined && tells(bytes, measuredAt, speed ?? deps.said()),
    check: () => {
      if (asked === undefined) ask();
    },
    busy: () => {
      if (asked === undefined || lost) return;
      [isBusy, silentSince] = [true, performance.now()];
      arm();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(next);
    },
  };
}
