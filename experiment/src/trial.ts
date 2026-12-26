import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import type { Measures } from "./measures.js";

import { HARMS, RANKINGS, SETTINGS, run } from "./run.js";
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
const ranking = RANKINGS.filter((each) => values.ranking.includes(each));
const directory = new URL("../.runs/", import.meta.url).pathname;
mkdirSync(directory, { recursive: true });

const cases = setting.flatMap((where) =>
  harm.flatMap((what) => ranking.map((how) => ({ harm: what, ranking: how, setting: where }))),
);

if (values.one) {
  const [only] = cases;
  if (only === undefined) throw new Error("no such case");
  const { lines, found, late } = await run({ ...only, seed: Number(values.seed) });
  const name = [only.setting, only.harm, only.ranking, values.seed].join("-");
  writeFileSync(
    `${directory}${name}.jsonl`,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  console.log(JSON.stringify({ found, late }));
  process.exit(0);
}

const seeds = Array.from({ length: Number(values.runs) }, (_, at) => Number(values.seed) + at);
const found = cases.map((each) => ({ ...each, runs: new Array<Measures>() }));
// a situation is played in both rankings at the same time, on a computer equally busy
const waiting = seeds.flatMap((seed) => found.map((each) => ({ each, seed })));
/** Later than this, a run says more about this computer than about the links, and is played again. */
const [MOST_LATE_MS, TIMES] = [150, 4];
type Case = (typeof cases)[number];

/** Plays one in a process of its own; nothing where that did not end. */
const play = async ({ setting: where, harm: what, ranking: how }: Case, seed: number) => {
  const child = Bun.spawn(
    [
      "bun",
      import.meta.path,
      "--one",
      "--seed",
      String(seed),
      "--setting",
      where,
      "--harm",
      what,
      "--ranking",
      how,
    ],
    { stderr: "ignore" },
  );
  const said = (await new Response(child.stdout).text()).trim().split("\n").at(-1) ?? "";
  if (!said.startsWith("{")) return undefined;
  // SAFETY: this script's own last line, written by the branch above
  return JSON.parse(said) as { readonly found: Measures; readonly late: number };
};
const work = async (): Promise<void> => {
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    const { each, seed } = next;
    const name = `${each.setting} ${each.harm} ${each.ranking} ${String(seed)}`;
    for (let time = 1; time <= TIMES; time += 1) {
      const played = await play(each, seed);
      const isLate = played !== undefined && played.late > MOST_LATE_MS;
      console.error(`${name}: ${played === undefined ? "did not end" : `${played.late} ms late`}`);
      if (played === undefined || (isLate && time < TIMES)) continue;
      if (isLate) console.error(`${name}: left out, this computer is too busy`);
      else each.runs.push(played.found);
      break;
    }
  }
};
await Promise.all(Array.from({ length: Number(values.jobs) }, work));
console.log(HEAD);
for (const { setting: where, harm: what, ranking: how, runs } of found)
  console.log(row([where, what, how], runs));
