/** One question to the far side of a link, and what had been handed to the link when it was asked. */
export interface Question {
  readonly id: number;
  readonly at: number;
  /** Bytes handed over since the question before it. */
  readonly bytes: number;
  /** How many frames had been handed over, where all of them were small. */
  readonly sent: number | undefined;
}

/** So many questions in a row are remembered: an answer to an older one is to none. */
const MOST = 8;
/** An open question is said again after this long where the link still carries other things, then twice as long each time. */
const [AGAIN_MS, LAST_AGAIN_MS] = [2000, 30_000];

/**
 * The questions asked of one link since it last answered.
 *
 * An answer may be to any of them, and not only to the newest: on a link that takes longer than the
 * wait, every answer is to a question that was given up, and a link that works would never be known
 * to (`formal/link-choice.tla.ts`, `ACCEPTS_LATE`).
 */
export const createQuestions = () => {
  let id = 0;
  let open: readonly Question[] = [];
  let [saidAt, again] = [0, AGAIN_MS];
  return {
    ask: (now: number, bytes: number, sent: number | undefined): Question => {
      id += 1;
      const asked = { at: now, bytes, id, sent };
      open = [...open.slice(1 - MOST), asked];
      saidAt = now;
      return asked;
    },
    /** The question an answer is to, where it is one of these; none of them is open after. */
    answered: (about: number): Question | undefined => {
      const asked = open.find((each) => each.id === about);
      if (asked !== undefined) [open, again] = [[], AGAIN_MS];
      return asked;
    },
    /**
     * Whether the newest question is to be said again now. Asked while other things come in over the
     * link, which holds up the wait for the answer: a question that was lost would stay open for good
     * (`ASKS_AGAIN`).
     */
    isDueAgain: (now: number): boolean => {
      if (open.length === 0 || now - saidAt < again) return false;
      [saidAt, again] = [now, Math.min(LAST_AGAIN_MS, again * 2)];
      return true;
    },
  };
};
