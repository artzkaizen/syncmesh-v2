import type { LinkRanking } from "@syncmesh/transport";

import { startRelay } from "@syncmesh/relay";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Line } from "./change-log.js";
import type { Harm, Medium } from "./links.js";
import type { Member } from "./venue.js";

import { openDevice } from "./device.js";
import { watchLateness } from "./lateness.js";
import { bluetooth, internet, wifi } from "./links.js";
import { measure, type Measures } from "./measures.js";
import { createStaff } from "./venue.js";

/**
 * Who takes part, and which two links they have: two devices beside each other with a network or with
 * the relay, or thirty on one network of whom each reaches a few over Bluetooth.
 */
export const SETTINGS = ["wifi", "relay", "venue"] as const;
export const HARMS = ["cut", "silent", "worse"] as const;
export const RANKINGS = ["fixed", "measured"] as const;
export type Setting = (typeof SETTINGS)[number];

/** When the link is harmed, how long is written for, and how long is waited for the rest. */
const [HARM_MS, WRITE_MS, TAIL_MS] = [8000, 28_000, 45_000];
/** How long the devices of a crowd are given to find each other before anything is written. */
const MEET_MS = { relay: 2000, venue: 6000, wifi: 2000 } satisfies Record<Setting, number>;
const STAFF = 30;

export interface RunOptions {
  readonly setting: Setting;
  readonly harm: Harm;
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
  readonly late: number;
}> => {
  const { setting, harm, ranking, seed } = options;
  const about = `${setting} ${harm} ${ranking} ${String(seed)}`;
  const lines: Line[] = [];
  const write = (line: string): void => void lines.push(JSON.parse(line));
  const staff =
    setting === "venue" ? createStaff(seed, STAFF, { everyMs: 5000, forMs: WRITE_MS }) : pair();
  const near = bluetooth((device) => staff.find(({ name }) => name === device)?.near);
  const relay =
    setting === "relay"
      ? await startRelay(0, { dataDir: mkdtempSync(join(tmpdir(), "relay-")) })
      : undefined;
  const other: Medium =
    relay === undefined ? wifi() : internet(`ws://localhost:${String(relay.port)}/venue`);
  // the one that is harmed is the one they use: the fastest by what it states, and never the
  // internet where there is a link between the two
  const used = setting === "relay" ? near : other;
  const devices = staff.map(({ name, writes }) => ({
    writes,
    ...openDevice({
      about,
      name,
      ranking,
      transports: [near.transport(name), other.transport(name)],
      write,
    }),
  }));
  await until(() => devices.every((device) => device.reaches() > 0), 15_000);
  await Bun.sleep(MEET_MS[setting]);
  const lateness = watchLateness();
  const later = (ms: number, act: () => void) => setTimeout(act, ms);
  for (const { writes, add } of devices) for (const at of writes) later(at, () => void add());
  const harmed = await new Promise<number>((resolve) =>
    later(HARM_MS, () => {
      used.harm(harm);
      devices[0]?.record.act(harm);
      resolve(Date.now());
    }),
  );
  await Bun.sleep(WRITE_MS - HARM_MS);
  await until(() => measure(lines).same, TAIL_MS);
  // the last second of traffic is said a second later
  await Bun.sleep(1200);
  return { late: lateness.stop(), lines, found: measure(lines, { at: harmed, link: used.name }) };
};
