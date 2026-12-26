import type { LinkRanking } from "@syncmesh/transport";

import type { Line } from "./change-log.js";
import type { Harm, Medium } from "./links.js";
import type { Member } from "./venue.js";

import { openDevice } from "./device.js";
import { bluetooth, internet, wifi } from "./links.js";
import { watchLoad, type Load } from "./load.js";
import { measure, type Measures } from "./measures.js";
import { startOwnRelay } from "./relay.js";
import { createStaff } from "./venue.js";

/**
 * Who takes part, and which links they have beside Bluetooth: two devices beside each other with a
 * network, with the relay or with `all`, or thirty on a network of whom each reaches a few over
 * Bluetooth, without the relay in `venue` and with it at an `event`.
 */
export const SETTINGS = ["wifi", "relay", "all", "venue", "event"] as const;
/**
 * What is harmed where a device has all three: the network alone, so that phones still have mobile
 * data; the internet behind it; or both, as when the access point fails that both go through.
 */
export const LOSSES = ["wifi", "internet", "both"] as const;
export type Loss = (typeof LOSSES)[number];
export const HARMS = ["cut", "silent", "worse"] as const;
export const RANKINGS = ["fixed", "measured"] as const;
export type Setting = (typeof SETTINGS)[number];

/** When the link is harmed, how long is written for, and how long is waited for the rest. */
const [HARM_MS, WRITE_MS, TAIL_MS] = [8000, 28_000, 45_000];
/** How long the devices of a crowd are given to find each other before anything is written. */
const MEET_MS = { few: 2000, many: 6000 };
const STAFF = 30;
const isMany = (setting: Setting): boolean => setting === "venue" || setting === "event";
export const hasAll = (setting: Setting): boolean => setting === "all" || setting === "event";

export interface RunOptions {
  readonly setting: Setting;
  readonly harm: Harm;
  /** Asked for only where there are all three ({@link hasAll}). */
  readonly loses: Loss;
  readonly ranking: LinkRanking;
  /** The same number is the same situation: who stands where, and who writes when. */
  readonly seed: number;
}

const until = async (holds: () => boolean, longest: number): Promise<void> => {
  const began = performance.now();
  while (!holds() && performance.now() - began < longest) await Bun.sleep(50);
};

const pair = (): readonly Member[] =>
  ["a", "b"].map((name) => ({
    name,
    near: ["a", "b"],
    writes: Array.from({ length: WRITE_MS / 500 }, (_, at) => at * 500),
  }));

/** Plays one situation in one ranking, and answers what every device recorded and what that comes to. */
export const run = async (
  options: RunOptions,
): Promise<{
  readonly lines: readonly Line[];
  readonly found: Measures;
  readonly load: Load;
}> => {
  const { setting, harm, loses, ranking, seed } = options;
  const about = `${setting} ${loses} ${harm} ${ranking} ${String(seed)}`;
  const lines: Line[] = [];
  const write = (line: string): void => void lines.push(JSON.parse(line));
  const staff = isMany(setting)
    ? createStaff(seed, STAFF, { everyMs: 5000, forMs: WRITE_MS })
    : pair();
  const near = bluetooth((device) => staff.find(({ name }) => name === device)?.near);
  const relay = setting === "relay" || hasAll(setting) ? await startOwnRelay() : undefined;
  const online = relay && internet(relay.url);
  const network = setting === "relay" ? undefined : wifi();
  const media = [near, network, online].filter((each) => each !== undefined);
  // of two, the one that is harmed is the one they use: the fastest by what it states, and never the
  // internet where there is a link between the two
  const lost: readonly (Medium | undefined)[] = hasAll(setting)
    ? [loses === "internet" ? undefined : network, loses === "wifi" ? undefined : online]
    : [network ?? near];
  const used = lost.find((each) => each !== undefined && each !== online);
  const devices = staff.map(({ name, writes }) => ({
    writes,
    ...openDevice({
      about,
      name,
      ranking,
      transports: (record) => media.map((each) => each.transport(name, record)),
      write,
    }),
  }));
  await until(() => devices.every((device) => device.reaches() > 0), 15_000);
  await Bun.sleep(isMany(setting) ? MEET_MS.many : MEET_MS.few);
  const watched = watchLoad();
  const later = (ms: number, act: () => void) => setTimeout(act, ms);
  for (const { writes, add } of devices) for (const at of writes) later(at, () => void add());
  const harmed = await new Promise<number>((resolve) =>
    later(HARM_MS, () => {
      for (const each of lost) each?.harm(harm);
      devices[0]?.record.act(harm);
      resolve(Date.now());
    }),
  );
  await Bun.sleep(WRITE_MS - HARM_MS);
  await until(() => measure(lines).same, TAIL_MS);
  // the last second of traffic is said a second later
  await Bun.sleep(1200);
  // without the internet nobody's changes go over another link between two devices
  const found = measure(lines, used && { at: harmed, link: used.name });
  relay?.stop();
  return { load: watched.stop(), lines, found };
};
