/**
 * Which of two links to one peer carries the changes, and does that end up being one that works?
 *
 * Mirrors the measured ranking: `packages/transport/src/link-health.ts` (a question follows what is
 * sent, an answer says that the link works, an answer that is overdue says that it does not) and
 * `peer-session.ts` (the link for a frame is the best one that is not lost and not slow). Link `a` is
 * the one its medium states to be faster.
 *
 * A link's network is `good`, `late` (it answers, but later than the first wait of 0.4 seconds),
 * `dead` (nothing gets through) or in a `drip` (something still comes in, but no answer does). It
 * changes twice at most, so every run settles.
 *
 * Assumed: on a good link the answer comes before the wait for it is over. Not modelled: a medium that
 * lets go of a silent link and dials again, which starts the link anew.
 *
 * Three rules can be switched off to see what each is for:
 */
/** A link that never answered is judged too, once the peer answered on another one. */
const JUDGES_UNANSWERED = true;
/** An answer to an earlier question of the same wait counts. */
const ACCEPTS_LATE = true;
/** A question whose wait is held up by what comes in is asked again. */
const ASKS_AGAIN = true;

type Name = "a" | "b";
type Net = "good" | "late" | "dead" | "drip";

/** What this device knows of one link, and what is in the air for it. */
interface Health {
  /** A question is open. */
  readonly asked: boolean;
  /** The open question, its answer, and an answer to an earlier question are on their way. */
  readonly question: boolean;
  readonly answer: boolean;
  readonly earlier: boolean;
  readonly answered: boolean;
  readonly lost: boolean;
  /** The open question has been open for long. */
  readonly slow: boolean;
  /** How often in a row an answer was overdue: 2 stands for more. */
  readonly turns: 0 | 1 | 2;
  /** The wait has been set by how long an answer really took. */
  readonly paced: boolean;
}
interface Nets {
  readonly a: Net;
  readonly b: Net;
}
interface Healths {
  readonly a: Health;
  readonly b: Health;
}
interface Flows {
  readonly a: boolean;
  readonly b: boolean;
}

const FRESH: Health = {
  answer: false,
  answered: false,
  asked: false,
  earlier: false,
  lost: false,
  paced: false,
  question: false,
  slow: false,
  turns: 0,
};

let nets: Nets;
/** Whether the peer keeps sending over a link. */
let flows: Flows = { a: false, b: false };
let healths: Healths = { a: FRESH, b: FRESH };
let changesLeft: 0 | 1 | 2 = 2;

const carries = (net: Net): boolean => net === "good" || net === "late";
const knows = (): boolean => healths.a.answered || healths.b.answered;
const isUsable = ({ lost, slow }: Health): boolean => !lost && !slow;
/** The link the next change goes over. */
const choice = (): Name => {
  if (isUsable(healths.a)) return "a";
  if (isUsable(healths.b)) return "b";
  if (!healths.a.lost) return "a";
  return healths.b.lost ? "a" : "b";
};
const set = (name: Name, next: Partial<Health>): void => {
  healths = { ...healths, [name]: { ...healths[name], ...next } };
};
const settle = (name: Name): void =>
  set(name, {
    answer: false,
    answered: true,
    asked: false,
    lost: false,
    paced: nets[name] === "late",
    question: false,
    slow: false,
    turns: 0,
  });

const isEarly = (name: Name): boolean =>
  nets[name] === "late" && !healths[name].lost && !healths[name].paced;

/** Something was sent over it, or it was quiet for a while: it is asked. @fair */
export const ask = (name: Name) => {
  if (healths[name].asked) return;
  set(name, { asked: true, question: true });
};

/** The far side gets the question and answers. @fair */
export const farSideAnswers = (name: Name) => {
  if (!healths[name].question || !carries(nets[name])) return;
  set(name, { answer: true, question: false });
};

/** A network that carries no answers loses what is under way. @fair */
export const networkLoses = (name: Name) => {
  const { question, answer, earlier } = healths[name];
  if (carries(nets[name]) || !(question || answer || earlier)) return;
  set(name, { answer: false, earlier: false, question: false });
};

/** The answer to the open question arrives. @fair */
export const answerArrives = (name: Name) => {
  if (!healths[name].answer || !carries(nets[name])) return;
  settle(name);
};

/** An answer to an earlier question arrives. @fair */
export const earlierAnswerArrives = (name: Name) => {
  if (!healths[name].earlier || !carries(nets[name])) return;
  set(name, { earlier: false });
  if (ACCEPTS_LATE && healths[name].asked) settle(name);
};

/** The wait for an answer is over: the link is judged, and asked again. @fair */
export const overdue = (name: Name) => {
  const { asked, lost, question, answer, earlier, answered, turns } = healths[name];
  // what comes in over a link that is not lost starts the wait again
  if (!asked || (flows[name] && !lost)) return;
  const underWay = (question || answer) && carries(nets[name]);
  // on a late link the first waits are shorter than an answer takes
  if (underWay && !isEarly(name)) return;
  const next = turns === 0 ? 1 : 2;
  set(name, {
    answer: false,
    earlier: earlier || underWay,
    lost: lost || answered || (JUDGES_UNANSWERED && next > 1 && knows()),
    question: true,
    turns: next,
  });
};

/** A question stays open: the link takes at least as long as that. @fair */
export const staysOpen = (name: Name) => {
  const { asked, slow, question, answer, answered } = healths[name];
  if (!asked || slow) return;
  if (!(answered || (JUDGES_UNANSWERED && knows()))) return;
  if (nets[name] === "good" && (question || answer)) return;
  set(name, { slow: true });
};

/** @fair */
export const askAgain = (name: Name) => {
  const { asked, lost, question, answer } = healths[name];
  if (!ASKS_AGAIN || !asked || lost || !flows[name] || question || answer) return;
  set(name, { question: true });
};

export const networkChanges = (name: Name, to: Net) => {
  if (changesLeft === 0 || nets[name] === to) return;
  changesLeft = changesLeft === 2 ? 1 : 0;
  nets = { ...nets, [name]: to };
  set(name, { paced: false });
  if (to === "dead") flows = { ...flows, [name]: false };
  if (to === "drip") flows = { ...flows, [name]: true };
};

export const peerSendsOrStops = (name: Name) => {
  if (changesLeft === 0 || nets[name] === "dead" || nets[name] === "drip") return;
  changesLeft = changesLeft === 2 ? 1 : 0;
  flows = { ...flows, [name]: !flows[name] };
};

const isKnown = (name: Name): boolean => healths[name].answered && !healths[name].lost;
/** A link that answers, however late, ends up known to work. @eventuallyAlways */
export const knownWhereItAnswers = () =>
  (!carries(nets.a) || isKnown("a")) && (!carries(nets.b) || isKnown("b"));

/** A good link ends up usable, whatever happened on it before. @eventuallyAlways */
export const usableWhereItIsGood = () =>
  (nets.a !== "good" || isUsable(healths.a)) && (nets.b !== "good" || isUsable(healths.b));

/** Changes end up going over a link that works, where there is one. @eventuallyAlways */
export const goesOverOneThatWorks = () => {
  if (nets.a === "good") return choice() === "a";
  if (nets.b === "good" && !carries(nets.a)) return choice() === "b";
  return true;
};
