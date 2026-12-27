/**
 * Does a device notice that what it sends to the relay is lost, and only then?
 *
 * Mirrors `packages/relay/src/liveness.ts` and runs the real ledger of unacknowledged writes,
 * `packages/relay/src/owed.ts`. The timers are actions here: a timer that may fire is an action
 * that may run. What comes from the room still arrives, which is the case the keepalive deadline
 * does not cover.
 *
 * Assumed: a room that is reached answers a question before the device gives up on it (it answers at
 * once, ahead of its other work, and the device waits 5 seconds and longer while much comes in).
 */
import { createOwed } from "../packages/relay/src/owed.ts";

type Write = "w1" | "w2" | "w3";
type Fate = "unsent" | "flying" | "acking" | "refused" | "lost" | "done";

let uplink: "works" | "dead" = "works";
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
  fates = { ...fates, [which]: uplink === "works" ? "flying" : "lost" };
};

/** The room takes a write in, or refuses it, which it never acknowledges. @fair */
export const roomTakes = (which: Write, accepts: boolean) => {
  if (fates[which] !== "flying") return;
  fates = { ...fates, [which]: accepts ? "acking" : "refused" };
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
  question = uplink === "works" ? "flying" : "lost";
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

/** No answer in time: the link is over, and the next one sends again what the room lacks. @fair */
export const giveUp = () => {
  if (question === "lost") isHungUp = true;
};

export const uplinkDies = () => {
  uplink = "dead";
};

const hungUp = (): boolean => isHungUp;

/** @view */
export const view = () => ({
  about,
  fates,
  isHungUp: hungUp(),
  owes: [...owed.mark()].sort(),
  question,
  uplink,
});

/** The link is ended only where the way up is dead. */
export const endsOnlyDeadLinks = () => !isHungUp || uplink === "dead";

/** A write that was lost is noticed. @leadsTo hungUp */
export const aWriteIsLost = () => Object.values(fates).includes("lost");
