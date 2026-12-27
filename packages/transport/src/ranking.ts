/**
 * How a device ranks the links it has to another one. `"measured"`: by how fast each one was just
 * seen to be, how much of what went over it was lost, and whether it still answers. `"fixed"`: by
 * the speed its medium states, whatever it does, until it has been silent for 12.5 seconds.
 *
 * Every device measures. The other one is what syncmesh did before, kept to be compared with.
 */
export type LinkRanking = "measured" | "fixed";
