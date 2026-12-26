import type { Member } from "./venue.js";

/**
 * What goes on beside the harm: nothing; a third of them are `away` from every link for 14 seconds
 * and go on writing; a third join `late`, with an empty copy; a third start their app again
 * (`restart`); all write 20 changes at once (`burst`); every fourth change is 10 KB (`large`); all
 * change the same five rows (`edits`); their clocks differ by up to four minutes (`clocks`); the
 * system stops them all for a second and a half every four seconds (`pauses`); or they
 * `walk` about, so that Bluetooth reaches others all the time.
 */
export const SITUATIONS = [
  "calm",
  "away",
  "late",
  "restart",
  "burst",
  "large",
  "edits",
  "clocks",
  "pauses",
  "walk",
] as const;
export type Situation = (typeof SITUATIONS)[number];

/** When it begins and ends for those it is about, from when the first change is written. */
export const [FROM_MS, TO_MS] = [5000, 19_000];
const [BURST_MS, BURST] = [10_000, 20];
const LARGE = "x".repeat(10_000);
const CLOCK_MS = 120_000;
/** How often an app is stopped by its system, and for how long. */
export const [PAUSE_EVERY_MS, PAUSE_MS] = [4000, 1500];
/** The rows that all change where they change the same ones. */
export const SHARED = Array.from({ length: 5 }, (_, at) => `shared-${String(at)}`);

/** Whether a situation that is about a third of them is about this one. */
export const isAbout = (member: number): boolean => member % 3 === 1;

/** One change: a new row, or another title for one that is there. */
interface Change {
  readonly id: string;
  readonly more?: string;
  readonly renames?: true;
}

/** What a device writes as its `count`-th change. */
export const change = (situation: Situation, name: string, count: number): Change => {
  if (situation === "edits")
    return {
      id: SHARED[count % SHARED.length] ?? "",
      more: `${name} ${String(count)}`,
      renames: true,
    };
  const id = `${name}-${String(count)}`;
  return situation === "large" && count % 4 === 0 ? { id, more: LARGE } : { id };
};

/** When somebody writes: those who join late or start again do not while they are not there. */
export const writeTimes = (
  { writes }: Member,
  situation: Situation,
  member: number,
): readonly number[] => {
  if (situation === "burst") return [...writes, ...Array.from({ length: BURST }, () => BURST_MS)];
  if (situation === "late" && isAbout(member)) return writes.filter((at) => at > TO_MS + 1000);
  if (situation === "restart" && isAbout(member))
    return writes.filter((at) => at < FROM_MS - 500 || at > FROM_MS + 3000);
  return writes;
};

/** By how much a clock is ahead: spread evenly over what it may be, and the first one is right. */
export const aheadMs = (situation: Situation, member: number): number =>
  situation === "clocks" ? (((member * 7) % 9) / 4 - 1) * CLOCK_MS * (member === 0 ? 0 : 1) : 0;
