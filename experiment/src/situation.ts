import type { Member } from "./venue.js";

/**
 * What goes on beside the harm: nothing; a third of them are `away` from every link for 14 seconds
 * and go on writing; a third join `late`, with an empty copy; a third start their app again
 * (`restart`); all write 20 changes at once (`burst`); every fourth change is 10 KB (`large`); all
 * change the same five rows (`edits`); their clocks differ by up to four minutes (`clocks`); the
 * system stops them all for a second and a half every four seconds (`pauses`); or they
 * `walk` about, so that Bluetooth reaches others all the time.
 *
 * Or they are `mixed`: a third has nothing but Bluetooth, a third no internet. Or they write seldom
 * (`sparse`), so that a link dies while nothing goes over it. Or a third joins late where there are
 * 1500 rows already (`heavy`). Or every eighth change is 150 KB (`huge`), which takes Bluetooth four
 * seconds.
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
  "mixed",
  "sparse",
  "heavy",
  "huge",
] as const;
export type Situation = (typeof SITUATIONS)[number];

/** When it begins and ends for those it is about, from when the first change is written. */
export const [FROM_MS, TO_MS] = [5000, 19_000];
const [BURST_MS, BURST] = [10_000, 20];
const LARGE = "x".repeat(10_000);
const HUGE = "x".repeat(150_000);
const CLOCK_MS = 120_000;
/** How often an app is stopped by its system, and for how long. */
export const [PAUSE_EVERY_MS, PAUSE_MS] = [4000, 1500];
/** The rows that all change where they change the same ones. */
export const SHARED = Array.from({ length: 5 }, (_, at) => `shared-${String(at)}`);

/** How many rows there are before anybody writes, where a newcomer has much to fetch. */
export const HEAVY_ROWS = 1500;
/** Whether a third of them joins late. */
export const joinsLate = (situation: Situation): boolean =>
  situation === "late" || situation === "heavy";
/** Whether somebody has a medium, by its name. */
export const hasMedium = (situation: Situation, member: number, medium: string): boolean => {
  if (situation !== "mixed" || medium === "bluetooth") return true;
  return member % 3 === 0 || (member % 3 === 2 && medium !== "relay");
};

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
  if (situation === "huge" && count % 8 === 0) return { id, more: HUGE };
  return situation === "large" && count % 4 === 0 ? { id, more: LARGE } : { id };
};

/** When somebody writes: those who join late or start again do not while they are not there. */
export const writeTimes = (
  { writes }: Member,
  situation: Situation,
  member: number,
): readonly number[] => {
  if (situation === "burst") return [...writes, ...Array.from({ length: BURST }, () => BURST_MS)];
  if (joinsLate(situation) && isAbout(member)) return writes.filter((at) => at > TO_MS + 1000);
  if (situation === "restart" && isAbout(member))
    return writes.filter((at) => at < FROM_MS - 500 || at > FROM_MS + 3000);
  return writes;
};

/** By how much a clock is ahead: spread evenly over what it may be, and the first one is right. */
export const aheadMs = (situation: Situation, member: number): number =>
  situation === "clocks" ? (((member * 7) % 9) / 4 - 1) * CLOCK_MS * (member === 0 ? 0 : 1) : 0;
