import { durationMs, Temporal } from "@syncmesh/temporal";

import type { RelayFrame } from "./frames.js";

import { kaFrame } from "./frames.js";
import { MUTE, UNANSWERED } from "./link-reasons.js";
import { createOwed } from "./owed.js";

/** How long a relay that was reached may say nothing at all, not even hello. */
const GREETS = Temporal.Duration.from({ seconds: 15 });
/** A write is acknowledged within this, or the room is asked whether it is there. */
const ACKED = Temporal.Duration.from({ seconds: 3 });
/** The answer to that takes no longer than this, and what is sent before it at so many bytes a second. */
const ANSWERED = Temporal.Duration.from({ seconds: 5 });
const SLOWEST = 4000;
/** So many times longer where at least so many bytes come in meanwhile: the answer is behind them. */
const [BUSY, MUCH] = [4, 16_000];
/** After a link that was ended for no answer, an answer may take so many times longer, at most. */
const MOST_PATIENCE = 32;
/** A timer that is later than this says that the app was stopped, and nothing of the room. */
const LATE_MS = 1000;

/** What is noticed of a relay link: that nothing comes any more, or that what is sent is not answered. */
export interface Liveness {
  /** The room's hello announced this keepalive; `answers`, it answers when it is asked for a sign. */
  readonly announce: (keepaliveMs: number, answers: boolean) => void;
  /** A new socket: its room has {@link GREETS} to say something. */
  readonly forget: () => void;
  /** This arrived, or something nobody can read: how long it may be quiet starts again. */
  readonly rearm: (frame?: RelayFrame, bytes?: number) => void;
  /** This left on the link; a write by its id. */
  readonly sent: (frame: Uint8Array, write?: string) => void;
  /** Disarms the deadlines. */
  readonly clear: () => void;
}

/**
 * A large frame the room said is coming ({@link comingFrame}). The link may be quiet for as long as
 * such a frame takes a slow network, and twice as long after each link that ended while one was under
 * way: how slow a network is nobody knows.
 */
const createComing = () => {
  let [bytes, since, slack] = [0, 0, 1];
  const usual = (): number => (bytes * 1000) / SLOWEST;
  return {
    said: (size: number): void => void ([bytes, since] = [size, performance.now()]),
    /** Something else came: the frame itself, where one was said. */
    arrived: (): void => {
      if (bytes > 0 && performance.now() - since <= usual()) slack = 1;
      bytes = 0;
    },
    /** How much longer than else the link may be quiet, in milliseconds. */
    extra: (): number => usual() * slack,
    isUnderWay: (): boolean => bytes > 0,
    /** The link is ended while one is under way. */
    gaveUp: (): void => {
      if (bytes > 0) slack = Math.min(MOST_PATIENCE, slack * 2);
      bytes = 0;
    },
  };
};

/** One question to the room: what waited when it was asked, and how long its answer may take. */
interface Asked {
  readonly owed: ReadonlySet<string>;
  readonly at: number;
  /** How long an answer may take on a network of the usual speed, and on this one. */
  readonly usual: number;
  readonly allowed: number;
  heard: number;
  waited: number;
  waitedForFrame: boolean;
}

/**
 * Watches one relay link, and ends it with `hangUp` when it is over.
 *
 * Nothing came for 2.5 times the keepalive the room announced: the relay is gone. That alone takes
 * 37 seconds, and never ends where only what this device sends is lost. So a write that is not
 * acknowledged is followed by one question, `ask`, which a room that works answers at once.
 *
 * How slow a network is nobody knows: a question waits behind a large write. So each link that was
 * ended for no answer doubles how long the next one waits for the bytes before the question, until an
 * answer comes in the usual time. The five seconds for the answer itself stay: a room that hangs is
 * left as soon as before.
 * Without that, a slow network would be hung up on in the middle of each try, for good
 * (`formal/relay-liveness.tla.ts`, `WAITS_LONGER`).
 */
export function createLiveness(
  hangUp: (why: string) => void,
  ask: (question: Uint8Array) => void,
): Liveness {
  let quiet = durationMs(GREETS);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  /** The writes nobody acknowledged, and the bytes sent since the room last answered. */
  const owed = createOwed();
  let [bytes, about, answers] = [0, 0, false];
  /** Kept from one link to the next. */
  let patience = 1;
  let asked: Asked | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Runs it after so long; asks instead, where the app was stopped meanwhile. */
  const after = (ms: number, run: () => void): void => {
    const due = performance.now() + ms;
    clearTimeout(timer);
    timer = setTimeout(() => (performance.now() - due > LATE_MS ? question() : run()), ms);
  };
  function question(): void {
    about += 1;
    const usual = durationMs(ANSWERED) + (bytes * 1000) / SLOWEST;
    asked = {
      // only what the bytes take is waited longer for: a room that hangs is still left in 5 seconds
      allowed: durationMs(ANSWERED) + ((bytes * 1000) / SLOWEST) * patience,
      at: performance.now(),
      heard: 0,
      owed: owed.mark(),
      usual,
      waited: 0,
      waitedForFrame: false,
    };
    after(asked.allowed, overdue);
    ask(kaFrame(about));
  }
  function overdue(): void {
    if (asked === undefined) return;
    // the answer waits behind a large frame that is still coming: for as long as that takes, once
    if (coming.isUnderWay() && !asked.waitedForFrame) {
      asked.waitedForFrame = true;
      return after(coming.extra(), overdue);
    }
    asked.waited += 1;
    if (asked.waited === BUSY || asked.heard < MUCH) {
      patience = Math.min(MOST_PATIENCE, patience * 2);
      return hangUp(UNANSWERED);
    }
    asked.heard = 0;
    after(asked.allowed, overdue);
  }
  const waitForAck = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (owed.any() && answers) after(durationMs(ACKED), question);
  };
  /** One write was acknowledged. */
  const acked = (id: string): void => {
    owed.acked(id);
    if (!owed.any()) bytes = 0;
    if (asked === undefined) waitForAck();
  };
  /** The question was answered: what was sent before it arrived, and one that is refused is never acknowledged. */
  const answered = (question: Asked): void => {
    owed.answered(question.owed);
    if (performance.now() - question.at <= question.usual) patience = 1;
    [asked, bytes] = [undefined, 0];
    waitForAck();
  };
  const coming = createComing();
  const mute = (): void => {
    coming.gaveUp();
    hangUp(MUTE);
  };
  const rearm = (frame?: RelayFrame, came = 0): void => {
    if (frame?.kind === "coming") coming.said(frame.bytes);
    else coming.arrived();
    clearTimeout(deadline);
    deadline = setTimeout(mute, quiet + coming.extra());
    if (asked !== undefined) asked.heard += came;
    if (frame?.kind === "ack") acked(frame.id);
    else if (frame?.kind === "ka" && frame.about === about && asked !== undefined) answered(asked);
  };
  const reset = (): void => {
    clearTimeout(timer);
    owed.clear();
    [bytes, answers, asked, timer] = [0, false, undefined, undefined];
  };
  return {
    announce: (keepaliveMs, does) => {
      quiet = keepaliveMs * 2.5;
      answers = does;
      rearm();
    },
    forget: () => {
      reset();
      quiet = durationMs(GREETS);
      rearm();
    },
    rearm,
    sent: (frame, write) => {
      bytes += frame.length;
      if (write === undefined) return;
      owed.sent(write);
      if (timer === undefined) waitForAck();
    },
    clear: () => {
      reset();
      clearTimeout(deadline);
    },
  };
}
