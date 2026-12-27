import type { RadioCosts, Search } from "@syncmesh/transport";

import { isNumber } from "@syncmesh/wire";

import type { BatteryGauge } from "./phone.js";

import { batteryGauge } from "./phone.js";

/** A radio as the bench drives it. A transport made with `createTransport` is one. */
export interface BenchedRadio {
  readonly search?: (how: Search) => void;
  /** Sends as much as it takes for a while; absent, sending is not measured. */
  readonly send?: () => Promise<void> | void;
  /** Whether it has a link; absent, or with none, what a link costs is not measured. */
  readonly linked?: () => boolean;
}

export interface BenchOptions {
  /** How long each state is held. Two minutes, and longer is better: a gauge moves in steps. */
  readonly holdMs?: number;
  readonly everyMs?: number;
  /** Hears what it is doing, for a person who waits. */
  readonly onStep?: (step: string) => void;
  /** The gauge to read; the phone's own, but in a test. */
  readonly gauge?: () => BatteryGauge | undefined;
}

/** Why nothing was measured, in words for the person who holds the phone. */
export class BenchRefused extends Error {
  override readonly name = "BenchRefused";
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** What flows out of the battery now, in milliwatts; nothing where the phone does not say. */
const draw = ({ microamps, millivolts }: BatteryGauge): number | undefined =>
  // a phone that has no such reading answers null, and an older module leaves it out
  isNumber(microamps) && isNumber(millivolts)
    ? (Math.abs(microamps) * millivolts) / 1_000_000
    : undefined;

/** The middle of what was read: one moment of a screen lighting up is not the radio's. */
const middle = (all: readonly number[]): number =>
  [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;

/**
 * Measures what a radio costs this phone in each of its states, by its battery's own gauge. What
 * it answers is what `createTransport({ costs })` takes, so that nobody types a guess.
 *
 * It measures the whole phone and takes away what it used with the radio off, so nothing else may
 * go on: unplugged, the screen at one brightness, and no other app at work.
 *
 * @example
 * const costs = await benchRadio(zigbee(stick), { onStep: console.log });
 */
export async function benchRadio(
  radio: BenchedRadio,
  options: BenchOptions = {},
): Promise<RadioCosts> {
  const { holdMs = 120_000, everyMs = 1000, onStep, gauge = batteryGauge } = options;
  const now = gauge();
  if (now === undefined || draw(now) === undefined)
    throw new BenchRefused(
      "this phone does not say what flows out of its battery: measure it with Xcode's power profiler, or on an Android phone",
    );
  if (now.charging)
    throw new BenchRefused("unplug the phone: while it charges nothing can be read");

  /** Holds one state and reads what the phone uses meanwhile. The first tenth is the change itself. */
  const hold = async (step: string, during?: () => Promise<void> | void): Promise<number> => {
    onStep?.(step);
    await wait(holdMs / 10);
    const read: number[] = [];
    const until = Date.now() + holdMs;
    while (Date.now() < until) {
      const at = gauge();
      if (at?.charging === true) throw new BenchRefused("the phone was plugged in meanwhile");
      const used = at === undefined ? undefined : draw(at);
      if (used !== undefined) read.push(used);
      await Promise.all([wait(everyMs), during?.()]);
    }
    return middle(read);
  };
  const searching = (how: Search): Promise<number> => {
    radio.search?.(how);
    return hold(`the radio ${{ off: "is off", wait: "waits", look: "looks" }[how]}`);
  };

  const without = await searching("off");
  const over = (used: number): number => Math.max(0, Math.round((used - without) * 10) / 10);
  const waits = over(await searching("wait"));
  const looks = over(await searching("look"));
  const linked = async (): Promise<Partial<RadioCosts>> => {
    if (radio.linked?.() !== true) return {};
    radio.search?.("off");
    const quiet = over(await hold("a link is up, and quiet"));
    if (radio.send === undefined) return { linked: quiet };
    return { linked: quiet, send: over(await hold("it sends", radio.send)) };
  };
  const costs = { wait: waits, look: looks, ...(await linked()) } satisfies RadioCosts;
  radio.search?.("wait");
  onStep?.("done");
  return costs;
}
