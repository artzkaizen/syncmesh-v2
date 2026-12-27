/**
 * Does a device notice that what it sends to the relay is lost, and only then?
 *
 * Mirrors `packages/relay/src/liveness.ts` and runs the real ledger of unacknowledged writes,
 * `packages/relay/src/owed.ts`. The timers are actions here: a timer that may fire is an action
 * that may run. What comes from the room still arrives, which is the case the keepalive deadline
 * does not cover.
 *
 * Assumed: over a way up that works, a room answers a question before the device gives up on it (it
 * answers at once, ahead of its other work). Over a slow one it may not: the question waits behind a
 * large write, and how slow the way is nobody knows. So a device that gave up for nothing waits twice
 * as long the next time. Switch that off to see why:
 */
const WAITS_LONGER = true;
/** How often the wait has to double before a slow way up is given the time it takes. */
const NEEDED = 2;
import { createOwed } from "../packages/relay/src/owed.ts";

type Write = "w1" | "w2" | "w3";
/** `nearly`: over a slow way up, it has been under way for long enough to arrive. */
type Fate = "unsent" | "flying" | "nearly" | "acking" | "refused" | "lost" | "done";

let uplink: "works" | "slow" | "dead" = "works";
/** How often the wait was doubled. */
let patience: 0 | 1 | 2 = 0;
/** What became of each write. */
interface Fates {
  readonly w1: Fate;
  readonly w2: Fate;
  readonly w3: Fate;
}
let fates: Fates = { w1: "unsent", w2: "unsent", w3: "unsent" };
let question: "none" | "flying" | "answering" | "lost" = "none";
/** What waited when the open question was asked. */
let about: readonly string[] = [];
let isHungUp = false;
const owed = createOwed();

/** The app writes: the write leaves, and is lost where the way up is dead. */
export const write = (which: Write) => {
  if (fates[which] !== "unsent" || isHungUp) return;
  owed.sent(which);
  fates = { ...fates, [which]: uplink === "dead" ? "lost" : "flying" };
};

/** The room takes a write in, or refuses it, which it never acknowledges. @fair */
export const roomTakes = (which: Write, accepts: boolean) => {
  if (fates[which] !== (uplink === "slow" ? "nearly" : "flying")) return;
  fates = { ...fates, [which]: accepts ? "acking" : "refused" };
};

/** Over a slow way up a write takes its time, and gets there only on a link that lasts. @fair */
export const staysUnderWay = (which: Write) => {
  if (uplink !== "slow" || isHungUp || fates[which] !== "flying") return;
  fates = { ...fates, [which]: "nearly" };
};

/** An acknowledgement arrives, however late. @fair */
export const acknowledged = (which: Write) => {
  if (fates[which] !== "acking") return;
  fates = { ...fates, [which]: "done" };
  owed.acked(which);
};

/** Three seconds without an acknowledgement: the room is asked whether it is there. @fair */
export const askRoom = () => {
  if (isHungUp || question !== "none" || !owed.any()) return;
  about = [...owed.mark()].sort();
  question = uplink === "dead" ? "lost" : "flying";
};

/** @fair */
export const roomAnswers = () => {
  if (question === "flying") question = "answering";
};

/** @fair */
export const answerArrives = () => {
  if (question !== "answering") return;
  question = "none";
  owed.answered(new Set(about));
};

/** No answer in time: the link is over. @fair */
export const giveUp = () => {
  if (question === "lost") isHungUp = true;
};

/** Over a slow way up the answer is still under way when the wait is over. */
export const giveUpTooSoon = () => {
  if (uplink !== "slow" || patience >= NEEDED || isHungUp) return;
  if (question !== "flying" && question !== "answering") return;
  isHungUp = true;
  if (WAITS_LONGER) patience = patience === 0 ? 1 : 2;
};

const again = (fate: Fate): Fate => {
  // what the room took in it still holds, and says so when the device joins again
  if (fate === "acking") return "done";
  // what was under way when the link ended is sent again, from its start
  return fate === "nearly" ? "flying" : fate;
};
/** The device dials again, and sends again what the room lacks. @fair */
export const dialAgain = () => {
  if (!isHungUp || uplink === "dead") return;
  isHungUp = false;
  question = "none";
  owed.clear();
  fates = { w1: again(fates.w1), w2: again(fates.w2), w3: again(fates.w3) };
  for (const which of ["w1", "w2", "w3"] as const) if (fates[which] === "flying") owed.sent(which);
};

export const uplinkDies = () => {
  uplink = "dead";
};
export const uplinkSlows = () => {
  if (uplink === "works") uplink = "slow";
};

const hungUp = (): boolean => isHungUp;

/** @view */
export const view = () => ({
  about,
  fates,
  isHungUp: hungUp(),
  patience,
  owes: [...owed.mark()].sort(),
  question,
  uplink,
});

/** A link over a way up that works well is never ended. */
export const endsNoLinkThatWorksWell = () => !isHungUp || uplink !== "works";

const isSettled = (fate: Fate): boolean =>
  fate === "unsent" || fate === "done" || fate === "refused";
/** Over a way up that works, however slowly, every write gets there and the link stands. @eventuallyAlways */
export const allGetsThere = () =>
  uplink === "dead" || (!isHungUp && Object.values(fates).every(isSettled));

/** A write that was lost is noticed. @leadsTo hungUp */
export const aWriteIsLost = () => Object.values(fates).includes("lost");
