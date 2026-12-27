/**
 * How hard a radio looks for other devices, and lets itself be found.
 *
 * `"off"`: not at all; the links it has go on. `"wait"`: as cheaply as the radio can, for as long
 * as nobody says otherwise. `"look"`: somebody is wanted now, whatever it costs, for a few seconds.
 */
export type Search = "off" | "wait" | "look";

/** Something this device opened for others to join, as a hotspot. */
export interface Hosted {
  /** What it takes to join it. It travels to the other device over a link that is encrypted already. */
  readonly invitation: Uint8Array;
  readonly close: () => void;
}

/** What a radio was measured to use, on a real device, by the bench (`benchRadio` in `@syncmesh/react-native/bench`). Only `wait` is needed: it is what decides whether a radio waits all day. */
export interface RadioCosts {
  /** Milliwatts more than without it, while it waits and while it looks. */
  readonly wait: number;
  readonly look?: number;
  /** Milliwatts with a link up and nothing on it, and while it sends. */
  readonly linked?: number;
  readonly send?: number;
  /** Milliseconds from being switched on to its first link. */
  readonly raiseMs?: number;
}
