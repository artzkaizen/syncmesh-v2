/**
 * Does every change of one device reach another, in order and once, over links that lose things and
 * hand them over in any order?
 *
 * Mirrors how a session sends (`packages/transport/src`): a change leaves once and is remembered as
 * under way (`offered.ts`); the receiver takes them in order, holds back one that came early
 * (`holdback.ts`, `intake.ts`) and says where it stands after each (`createConfirming`); when nothing
 * is confirmed for a while the sender forgets what was under way, asks where the receiver stands and
 * hands on from the last place it heard (`offered.ts`, the timer; `owing.ts`, the round).
 *
 * Two links to one peer are the same as one that reorders, so the choice of link is no part of this.
 *
 * Assumed: of what is sent again and again, something arrives in the end. Not modelled: the receiver
 * saying which changes it holds ahead of a gap, which only saves sending those again.
 */
const CHANGES = 3;
/** So many may be under way at once. */
const WINDOW = 2;

type Seq = 1 | 2 | 3;
type Place = 0 | Seq;

/** How many changes the sender has written. */
let written: Place = 0;
/** Where the sender last heard that the receiver stands, and how far it handed on since. */
let heard: Place = 0;
let handed: Place = 0;
/** Sent and not confirmed. */
let underWay: readonly Seq[] = [];
/** What the receiver has taken in, in order, and what it holds back behind a gap. */
let taken: Place = 0;
let heldBack: readonly Seq[] = [];
/** In the air: changes to the receiver, and to the sender where the receiver stands. */
let changesFlying: readonly Seq[] = [];
let placesFlying: readonly Place[] = [];
let isAsked = false;

const withOne = <N extends number>(all: readonly N[], one: N): readonly N[] =>
  all.includes(one) ? all : [...all, one].sort((x, y) => x - y);
const without = <N extends number>(all: readonly N[], one: N): readonly N[] =>
  all.filter((each) => each !== one);
// SAFETY: one more than a place below the last is a change that exists
const after = (place: Place): Seq => (place + 1) as Seq;

const send = (seq: Seq): void => {
  changesFlying = withOne(changesFlying, seq);
  underWay = withOne(underWay, seq);
  handed = seq;
};

/** The app writes. The change leaves at once where nothing waits before it. */
export const write = () => {
  if (written === CHANGES) return;
  const isNext = handed === written && underWay.length < WINDOW;
  written = after(written);
  if (isNext) send(written);
};

/** The round goes on: the next change that waits is handed over. @fair */
export const handOn = () => {
  if (handed >= written || underWay.length >= WINDOW) return;
  send(after(handed));
};

/** A change arrives: taken in, held back, or known already. The receiver says where it stands. @strongFair */
export const changeArrives = (seq: Seq) => {
  if (!changesFlying.includes(seq)) return;
  changesFlying = without(changesFlying, seq);
  if (seq > taken + 1) heldBack = withOne(heldBack, seq);
  if (seq === taken + 1) {
    taken = seq;
    while (taken < CHANGES && heldBack.includes(after(taken))) {
      taken = after(taken);
      heldBack = without(heldBack, taken);
    }
  }
  placesFlying = withOne(placesFlying, taken);
};

/** The sender hears where the receiver stands: what is at or below it is confirmed. @strongFair */
export const placeArrives = (place: Place) => {
  if (!placesFlying.includes(place)) return;
  placesFlying = without(placesFlying, place);
  if (place > heard) heard = place;
  underWay = underWay.filter((seq) => seq > heard);
  if (handed < heard) handed = heard;
};

/** Nothing was confirmed for a while: what was under way is forgotten, and the receiver is asked. @fair */
export const noWordForAWhile = () => {
  if (underWay.length === 0) return;
  underWay = [];
  handed = heard;
  isAsked = true;
};

/** The receiver is asked where it stands, and says so. @strongFair */
export const questionArrives = () => {
  if (!isAsked) return;
  isAsked = false;
  placesFlying = withOne(placesFlying, taken);
};

export const aChangeIsLost = (seq: Seq) => {
  changesFlying = without(changesFlying, seq);
};
export const aPlaceIsLost = (place: Place) => {
  placesFlying = without(placesFlying, place);
};
export const theQuestionIsLost = () => {
  isAsked = false;
};

/** The sender never believes more than is so, and the receiver never takes what was not written. */
export const believesNoMoreThanIsSo = () => heard <= taken && taken <= written;
/** What is held back is ahead of a gap, and nothing is taken twice. */
export const holdsBackOnlyAhead = () => heldBack.every((seq) => seq > taken + 1);
/** What is under way was written, and is not confirmed yet. */
export const underWayIsOwed = () => underWay.every((seq) => seq > heard && seq <= handed);

/** All that was written arrives, and then nothing is sent any more. @eventuallyAlways */
export const allArrivesAndItGoesQuiet = () => taken === written && underWay.length === 0;
