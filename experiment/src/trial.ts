import type { LinkRanking } from "@syncmesh/transport";

import { startRelay } from "@syncmesh/relay";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Line } from "./change-log.js";
import type { Harm, Medium } from "./links.js";

import { openDevice } from "./device.js";
import { bluetooth, internet, wifi } from "./links.js";
import { measure } from "./measures.js";

/**
 * One run of two devices that have two links, of which the one they use is harmed after a while.
 *
 *   bun run trial                                     every case, once in each ranking
 *   bun run trial -- <wifi|relay> <cut|silent|worse> <measured|fixed> [repetition]
 */
const PAIRS = ["wifi", "relay"] as const;
const HARMS = ["cut", "silent", "worse"] as const;
const RANKINGS = ["fixed", "measured"] as const;
/** When the link is harmed, how long is written for, how often, and how long is waited then. */
const [HARM_MS, WRITE_MS, EVERY_MS, TAIL_MS] = [8000, 28_000, 500, 40_000];

const until = async (holds: () => boolean, longest: number): Promise<void> => {
  const began = performance.now();
  while (!holds() && performance.now() - began < longest) await Bun.sleep(50);
};

const run = async (pair: string, how: Harm, ranking: LinkRanking, about: string) => {
  const lines: Line[] = [];
  const write = (line: string): void => void lines.push(JSON.parse(line));
  const relay =
    pair === "relay"
      ? await startRelay(0, { dataDir: mkdtempSync(join(tmpdir(), "relay-")) })
      : undefined;
  const near = bluetooth();
  const other: Medium =
    relay === undefined ? wifi() : internet(`ws://localhost:${String(relay.port)}/venue`);
  // the one that is harmed is the one they use: the fastest by what it states, and never the
  // internet where there is a link between the two
  const used = pair === "relay" ? near : other;
  const devices = ["a", "b"].map((name) =>
    openDevice({
      about,
      name,
      ranking,
      transports: [near.transport(name), other.transport(name)],
      write,
    }),
  );
  await until(() => devices.every((device) => device.reaches() > 0), 10_000);
  await Bun.sleep(2000);
  const began = performance.now();
  let taken: number | undefined;
  while (performance.now() - began < WRITE_MS) {
    if (taken === undefined && performance.now() - began > HARM_MS) {
      taken = Date.now();
      used.harm(how);
      devices[0]?.record.act(how);
    }
    await Promise.all(devices.map((device) => device.add()));
    await Bun.sleep(EVERY_MS);
  }
  await until(() => measure(lines).same, TAIL_MS);
  // the last second of traffic is said a second later
  await Bun.sleep(1200);
  return { lines, taken };
};

const [pair, how, ranking, repetition = "1"] = process.argv.slice(2);
const directory = new URL("../.runs/", import.meta.url).pathname;

if (pair === undefined) {
  const all = PAIRS.flatMap((links) =>
    HARMS.flatMap((harm) => RANKINGS.map((each) => [links, harm, each] as const)),
  );
  const said = await Promise.all(
    all.map(async (each) => {
      const child = Bun.spawn(["bun", import.meta.path, ...each], { stderr: "inherit" });
      return new Response(child.stdout).text();
    }),
  );
  console.log(
    "| Links | What happens | Ranking | Delivered | In 30 s | Median | 95% | Switched after | Bytes each | Measuring | Same |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  console.log(said.join("").trim());
} else {
  // SAFETY: the names a person types, and the ones above; anything else fails at once in a run
  const [harm, rank] = [how as Harm, ranking as LinkRanking];
  const about = `${pair} ${harm} ${rank} ${repetition}`;
  const { lines, taken } = await run(pair, harm, rank, about);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    `${directory}${about.replaceAll(" ", "-")}.jsonl`,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  const found = measure(lines, taken);
  const share = (part: number): string => `${(100 * part).toFixed(0)}%`;
  const ms = (value: number | undefined): string =>
    value === undefined ? "-" : `${(value / 1000).toFixed(2)} s`;
  console.log(
    `| Bluetooth + ${pair} | ${harm} | ${rank} | ${share(found.delivered)} | ${share(found.inTime)} | ${ms(found.median)} | ${ms(found.p95)} | ${found.switched.map(ms).join(", ") || "never"} | ${found.bytesEach.toFixed(0)} | ${found.measuringEach.toFixed(0)} | ${found.same ? "yes" : "no"} |`,
  );
  process.exit(0);
}
