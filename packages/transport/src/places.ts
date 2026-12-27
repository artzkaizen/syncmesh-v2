/**
 * How a device stands with its links, which it says in the air: it looks for more, it has enough and
 * room for another, or it has as many as its radio carries.
 *
 * Without this a room of twenty phones never comes to rest. One that is full dials on, the one it
 * reached lets go of somebody to stay within its own number, and that one dials again.
 */
export type Need = "wants" | "room" | "full";

/** In the order they are written into an announcement. */
export const NEEDS = ["wants", "room", "full"] as const satisfies readonly Need[];

/**
 * A device looks for one link fewer than it may have. The last place is for somebody who has none,
 * so that nobody stands before a room where everybody is full.
 */
export const readNeed = (links: number, most: number): Need => {
  if (links >= most) return "full";
  return links >= Math.max(1, most - 1) ? "room" : "wants";
};

/** Whether a link between the two is worth making, for the one that looks for links. */
export const isWorthDialling = (links: number, most: number, theirs: Need): boolean =>
  // a device with no link at all may ask one that is full, which then lets go of somebody
  readNeed(links, most) === "wants" && (theirs !== "full" || links === 0);
