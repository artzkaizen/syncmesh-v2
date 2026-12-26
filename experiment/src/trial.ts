import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import type { Measures } from "./measures.js";

import { isTooMuch, type Load } from "./load.js";
import { HARMS, LOSSES, RANKINGS, SETTINGS, hasAll, run } from "./run.js";
import { usePlatformSigner } from "./signer.js";
import { HEAD, row } from "./table.js";

/**
 * Plays the cases, each in both rankings, and prints what they came to.
 *
 *   bun run trial                              two devices with a network, every case once
 *   bun run trial -- --setting venue --runs 5  thirty devices, five situations
 *   bun run trial -- --setting relay --harm silent --ranking measured --seed 3
 */
const { values } = parseArgs({
  options: {
    setting: { type: "string", multiple: true, default: ["wifi"] },
    harm: { type: "string", multiple: true, default: [...HARMS] },
    /** What is harmed, where a device has Bluetooth, a network and the relay. */
    loses: { type: "string", multiple: true, default: [...LOSSES] },
    ranking: { type: "string", multiple: true, default: [...RANKINGS] },
    runs: { type: "string", default: "1" },
    seed: { type: "string", default: "1" },
    /** How many are played at once, each in a process of its own. */
    jobs: { type: "string", default: "6" },
    /** Set by this script for the processes it starts. */
    one: { type: "boolean", default: false },
  },
});
const setting = SETTINGS.filter((each) => values.setting.includes(each));
const harm = HARMS.filter((each) => values.harm.includes(each));
const loses = LOSSES.filter((each) => values.loses.includes(each));
const ranking = RANKINGS.filter((each) => values.ranking.includes(each));
const directory = new URL("../.runs/", import.meta.url).pathname;
mkdirSync(directory, { recursive: true });

const cases = setting.flatMap((where) =>
  (hasAll(where) ? loses : (["wifi"] as const)).flatMap((lost) =>
    harm.flatMap((what) =>
      ranking.map((how) => ({ harm: what, loses: lost, ranking: how, setting: where })),
    ),
  ),
);
type Case = (typeof cases)[number];
/** What it is called: whoever has all three links says as well which of them it loses. */
const titles = (each: Case): readonly string[] => [
  hasAll(each.setting) ? `${each.setting}, loses ${each.loses}` : each.setting,
  each.harm,
  each.ranking,
];

if (values.one) {
  const [only] = cases;
  if (only === undefined) throw new Error("no such case");
  usePlatformSigner();
  const { lines, found, load } = await run({ ...only, seed: Number(values.seed) });
  const name = [...titles(only), values.seed].join("-").replace(", loses ", "-");
  writeFileSync(
    `${directory}${name}.jsonl`,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  console.log(JSON.stringify({ found, load }));
  process.exit(0);
}

const seeds = Array.from({ length: Number(values.runs) }, (_, at) => Number(values.seed) + at);
const found = cases.map((each) => ({ ...each, runs: new Array<Measures>() }));
// a situation is played in both rankings at the same time, on a computer equally busy
const waiting = seeds.flatMap((seed) => found.map((each) => ({ each, seed })));
/** A run the computer was too busy for says more about it than about the links, and is played again. */
const TIMES = 4;

/** Plays one in a process of its own; nothing where that did not end. */
const play = async (each: Case, seed: number) => {
  const child = Bun.spawn(
    [
      "bun",
      import.meta.path,
      "--one",
      "--seed",
      String(seed),
      "--setting",
      each.setting,
      "--loses",
      each.loses,
      "--harm",
      each.harm,
      "--ranking",
      each.ranking,
    ],
    { stderr: "ignore" },
  );
  const said = (await new Response(child.stdout).text()).trim().split("\n").at(-1) ?? "";
  if (!said.startsWith("{")) return undefined;
  // SAFETY: this script's own last line, written by the branch above
  return JSON.parse(said) as { readonly found: Measures; readonly load: Load };
};
const work = async (): Promise<void> => {
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    const { each, seed } = next;
    const name = `${titles(each).join(" ")} ${String(seed)}`;
    for (let time = 1; time <= TIMES; time += 1) {
      const played = await play(each, seed);
      if (played === undefined) {
        console.error(`${name}: did not end`);
        continue;
      }
      const { late, busy } = played.load;
      console.error(`${name}: ${String(late)} ms late, ${busy.toFixed(2)} busy`);
      if (!isTooMuch(played.load)) each.runs.push(played.found);
      else if (time < TIMES) continue;
      else console.error(`${name}: left out, this computer is too busy`);
      break;
    }
  }
};
await Promise.all(Array.from({ length: Number(values.jobs) }, work));
console.log(HEAD);
for (const each of found) console.log(row(titles(each), each.runs));
