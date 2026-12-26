import type { LinkRanking } from "@syncmesh/transport";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Line } from "./change-log.js";
import type { Medium } from "./links.js";
import type { Harm } from "./pipe.js";
import type { Situation } from "./situation.js";
import type { Member } from "./venue.js";

import { bluetooth, internet, wifi } from "./links.js";
import { watchLoad, type Load } from "./load.js";
import { measure, type Measures } from "./measures.js";
import { openMembers } from "./members.js";
import { startOwnRelay } from "./relay.js";
import { PAUSE_EVERY_MS, PAUSE_MS } from "./situation.js";
import { createStaff, createWalk } from "./venue.js";

/**
 * Who takes part, and which links they have beside Bluetooth: two devices beside each other with a
 * network, with the relay or with `all`, two who have nothing but the relay (`apart`) or nothing but
 * Bluetooth (`beside`), or a crowd on a network of whom each reaches a few over
 * Bluetooth, without the relay in `venue` and with it at an `event`.
 */
export const SETTINGS = ["wifi", "relay", "all", "apart", "beside", "venue", "event"] as const;
/**
 * What is harmed where a device has all three: the network alone, so that phones still have mobile
 * data; the internet behind it; both, as when the access point fails that both go through;
 * Bluetooth alone; or `every` link there is.
 */
export const LOSSES = ["wifi", "internet", "both", "bluetooth", "every"] as const;
export type Loss = (typeof LOSSES)[number];
export const RANKINGS = ["fixed", "measured"] as const;
export type Setting = (typeof SETTINGS)[number];

/** When the link is harmed, how long is written for, and how long is waited for the rest. */
const [HARM_MS, WRITE_MS, TAIL_MS] = [8000, 28_000, 45_000];
/** How long the devices of a crowd are given to find each other before anything is written. */
const MEET_MS = { few: 2000, many: 6000 };
const STEP_MS = 500;
const isMany = (setting: Setting): boolean => setting === "venue" || setting === "event";
export const hasAll = (setting: Setting): boolean => setting === "all" || setting === "event";

const isOnline = (setting: Setting): boolean =>
  setting === "relay" || setting === "apart" || hasAll(setting);

export interface RunOptions {
  readonly setting: Setting;
  readonly harm: Harm;
  /** Asked for only where there are all three ({@link hasAll}). */
  readonly loses: Loss;
  readonly situation: Situation;
  readonly ranking: LinkRanking;
  /** The same number is the same venue: who stands where, and who writes when. */
  readonly seed: number;
  /** How many a crowd is. */
  readonly size: number;
}

const until = async (holds: () => boolean, longest: number): Promise<void> => {
  const began = performance.now();
  while (!holds() && performance.now() - began < longest) await Bun.sleep(50);
};

const pair = (): readonly Member[] =>
  ["a", "b"].map((name, at) => ({
    name,
    near: ["a", "b"],
    place: { x: 25 + 10 * at, y: 20 },
    writes: Array.from({ length: WRITE_MS / 500 }, (_, count) => count * 500),
  }));

/** The media of a setting, and which of them are harmed. */
const openMedia = (
  { setting, loses }: Pick<RunOptions, "setting" | "loses">,
  near: (device: string) => readonly string[] | undefined,
  url: string | undefined,
) => {
  const radio = bluetooth(near);
  const network = setting === "wifi" || setting === "venue" || hasAll(setting) ? wifi() : undefined;
  const online = url === undefined ? undefined : internet(url);
  const media = [setting === "apart" ? undefined : radio, network, online].filter(
    (each) => each !== undefined,
  );
  const lost = {
    bluetooth: [radio],
    both: [network, online],
    every: media,
    internet: [online],
    wifi: [network],
  } satisfies Readonly<Record<Loss, readonly (Medium | undefined)[]>>;
  // of two, the one that is harmed is the one they use: the fastest by what it states, and never the
  // internet where there is a link between the two
  const harmed = hasAll(setting)
    ? lost[loses]
    : [setting === "apart" ? online : (network ?? radio)];
  return { harmed: harmed.filter((each) => each !== undefined), media, radio };
};

/** Has them walk, and their system stop them, as the situation says; answers what ends the stopping. */
const goOn = (
  situation: Situation,
  walk: ReturnType<typeof createWalk> | undefined,
  radio: ReturnType<typeof bluetooth>,
): (() => void) => {
  if (walk !== undefined)
    setInterval(() => {
      walk.step(STEP_MS / 1000);
      radio.moved();
    }, STEP_MS);
  if (situation !== "pauses") return () => undefined;
  const pausing = setInterval(() => Bun.sleepSync(PAUSE_MS), PAUSE_EVERY_MS);
  return () => clearInterval(pausing);
};

/** Plays one situation in one ranking, and answers what every device recorded and what that comes to. */
export const run = async (
  options: RunOptions,
): Promise<{
  readonly lines: readonly Line[];
  readonly found: Measures;
  readonly load: Load;
}> => {
  const { setting, harm, loses, situation, ranking, seed, size } = options;
  const lines: Line[] = [];
  const staff = isMany(setting)
    ? createStaff(seed, size, { everyMs: 5000, forMs: WRITE_MS })
    : pair();
  const walk = situation === "walk" ? createWalk(staff, seed) : undefined;
  const near = walk?.near ?? ((device: string) => staff.find(({ name }) => name === device)?.near);
  const relay = isOnline(setting) ? await startOwnRelay() : undefined;
  const { harmed, media, radio } = openMedia(options, near, relay?.url);
  const directory = mkdtempSync(join(tmpdir(), "experiment-"));
  const members = openMembers({
    about: `${setting} ${loses} ${harm} ${situation} ${ranking} ${String(seed)}`,
    directory,
    media,
    ranking,
    situation,
    staff,
    write: (line) => void lines.push(JSON.parse(line)),
  });
  await until(members.haveMet, 15_000);
  await members.prepare();
  await Bun.sleep(isMany(setting) ? MEET_MS.many : MEET_MS.few);
  const watched = watchLoad();
  members.begin();
  const stop = goOn(situation, walk, radio);
  await Bun.sleep(HARM_MS);
  for (const each of harmed) each.harm(harm, (device) => members.isHalf(device));
  members.act(harm);
  const at = Date.now();
  await Bun.sleep(WRITE_MS - HARM_MS);
  stop();
  await until(() => measure(lines).same, TAIL_MS);
  // the last second of traffic is said a second later
  await Bun.sleep(1200);
  await members.show();
  // without the internet nobody's changes go over another link between two devices
  const used = harmed.find(({ name }) => name !== "relay");
  const found = measure(lines, used && { at, link: used.name });
  relay?.stop();
  rmSync(directory, { recursive: true, force: true });
  return { load: watched.stop(), lines, found };
};
