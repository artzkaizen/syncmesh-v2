import { Temporal, durationMs } from "@syncmesh/temporal";

/**
 * How long the rooms of a process may keep its event loop before it looks at its timers and its
 * other connections again. A frame under way is finished first.
 */
export const SLICE = Temporal.Duration.from({ milliseconds: 20 });
const SLICE_MS = durationMs(SLICE);

/** Shares one event loop between the rooms on it and everything else that needs it. */
export interface Pace {
  /** Whether this turn of the loop has time left. */
  readonly left: () => boolean;
  /** Resolves in a later turn, with time in it again. */
  readonly next: () => Promise<void>;
}

/**
 * What a socket sends, and what a room does with it, settles in one turn of the loop however much
 * there is: a hundred devices that come back at once would keep every timer waiting until all
 * they brought was stored. Work asks here before it begins, and goes on in a later turn when this
 * one's time is spent.
 */
export function createPace(): Pace {
  let began: number | undefined;
  let turn: { readonly over: Promise<void>; readonly end: () => void } | undefined;
  const open = () => {
    let end = (): void => undefined;
    const over = new Promise<void>((resolve) => (end = resolve));
    return { over, end };
  };
  /** The turn this is: the first to ask in it starts its time, and a timer is where it ends. */
  const now = () => {
    if (turn !== undefined && began !== undefined) return { began, turn };
    began = performance.now();
    turn = open();
    setTimeout(() => {
      const ending = turn;
      began = undefined;
      turn = undefined;
      ending?.end();
    }, 0);
    return { began, turn };
  };
  return {
    left: () => performance.now() - now().began < SLICE_MS,
    next: () => now().turn.over,
  };
}

/** The one pace of a process: its event loop is one, however many hosts and rooms are on it. */
export const pace = createPace();

/** Runs `work` in this turn of the loop while it has time left, and else in a later one. */
export const paced = (work: () => Promise<void>): Promise<void> =>
  pace.left() ? work() : pace.next().then(() => paced(work));
