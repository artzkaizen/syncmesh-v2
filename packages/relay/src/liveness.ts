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
 * Watches one relay link, and ends it with `hangUp` when it is over.
 *
 * Nothing came for 2.5 times the keepalive the room announced: the relay is gone. That alone takes
 * 37 seconds, and never ends where only what this device sends is lost. So a write that is not
 * acknowledged is followed by one question, `ask`, which a room that works answers at once.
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
  let asked:
    | {
        readonly owed: ReadonlySet<string>;
        readonly allowed: number;
        heard: number;
        waited: number;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Runs it after so long; asks instead, where the app was stopped meanwhile. */
  const after = (ms: number, run: () => void): void => {
    const due = performance.now() + ms;
    clearTimeout(timer);
    timer = setTimeout(() => (performance.now() - due > LATE_MS ? question() : run()), ms);
  };
  function question(): void {
    about += 1;
    asked = {
      allowed: durationMs(ANSWERED) + (bytes * 1000) / SLOWEST,
      heard: 0,
      owed: owed.mark(),
      waited: 0,
    };
    after(asked.allowed, overdue);
    ask(kaFrame(about));
  }
  function overdue(): void {
    if (asked === undefined) return;
    asked.waited += 1;
    if (asked.waited === BUSY || asked.heard < MUCH) return hangUp(UNANSWERED);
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
  const answered = (question: { readonly owed: ReadonlySet<string> }): void => {
    owed.answered(question.owed);
    [asked, bytes] = [undefined, 0];
    waitForAck();
  };
  const rearm = (frame?: RelayFrame, came = 0): void => {
    clearTimeout(deadline);
    deadline = setTimeout(() => hangUp(MUTE), quiet);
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
