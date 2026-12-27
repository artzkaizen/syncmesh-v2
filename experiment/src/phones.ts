import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import type { Line } from "./change-log.js";

import { clock, openPhone, type Phone } from "./adb.js";
import { measure, type Measures } from "./measures.js";
import { startOwnRelay, type OwnRelay } from "./relay.js";
import { HEAD, row } from "./table.js";
import { trialLink } from "./trial-link.js";

/**
 * Plays a run on phones: real ones on cables, or emulators. Each has Bluetooth, the network it is on
 * and a relay on this computer; the app on it writes and records, and this script tells it when, harms
 * a link, and counts from what the phones recorded as `trial` does from a simulation.
 *
 *   bun run phones -- --harm silent --runs 3
 *   bun run phones -- --phone R58N… --phone R3CT… --host 192.168.1.20 --harm cut
 */
const { values } = parseArgs({
  options: {
    /** The phones, by serial as `adb devices` lists them. */
    phone: { type: "string", multiple: true, default: ["emulator-5554", "emulator-5556"] },
    /** `silent` freezes the relay, `cut` ends it, `bluetooth` switches the first phone's off. */
    harm: { type: "string", multiple: true, default: ["silent"] },
    ranking: { type: "string", multiple: true, default: ["fixed", "measured"] },
    runs: { type: "string", default: "1" },
    /** Where the phones reach this computer: an emulator at 10.0.2.2, a phone at its address. */
    host: { type: "string", default: "10.0.2.2" },
    /** How many seconds the phones are given to find each other before they write. */
    meet: { type: "string", default: "25" },
  },
});
const HARMS = ["none", "silent", "cut", "bluetooth"] as const;
type Harm = (typeof HARMS)[number];
const [HARM_MS, WRITE_MS, EVERY_MS, TAIL_MS] = [8000, 28_000, 500, 60_000];
const MARK = "TRIAL ";
const directory = new URL("../.runs/", import.meta.url).pathname;
mkdirSync(directory, { recursive: true });

const until = (at: number): Promise<void> => Bun.sleep(Math.max(0, at - clock()));

/** Every line the phones recorded so far. */
const collect = async (phones: readonly Phone[]): Promise<readonly Line[]> => {
  const said = await Promise.all(phones.map((each) => each.read(MARK)));
  return said.flat().flatMap((line) => {
    try {
      // SAFETY: written by `createChangeLog` on the phone, which writes nothing else under this mark
      return [JSON.parse(line) as Line];
    } catch {
      return [];
    }
  });
};

/** Whether each phone has said what it shows, and all show the same and hold the same. */
const isSettled = (lines: readonly Line[], phones: number): boolean => {
  const { same, alike } = measure(lines);
  const shown = new Set(lines.flatMap((line) => (line.kind === "shows" ? [line.device] : [])));
  return same && alike && shown.size === phones;
};

const harmNow = async (harm: Harm, relay: OwnRelay, phones: readonly Phone[]): Promise<void> => {
  if (harm === "silent") relay.freeze();
  if (harm === "cut") relay.stop();
  if (harm === "bluetooth") await phones[0]?.bluetooth(false);
};

/** One run on the phones, and what it came to. */
const play = async (
  phones: readonly Phone[],
  harm: Harm,
  ranking: "fixed" | "measured",
  run: number,
): Promise<Measures> => {
  const about = `phones ${harm} ${ranking} ${String(run)}`;
  const relay = await startOwnRelay();
  for (const each of phones)
    if (!(await each.reaches(values.host)))
      throw new Error(`${each.serial} does not get to this computer at ${values.host}`);
  await Promise.all(phones.map((each) => each.reset()));
  const clocks = await Promise.all(phones.map((each) => each.readClock()));
  const beginsAt = Math.round(clock() + Number(values.meet) * 1000);
  // all at once: an app that opens later has less time to find the others
  await Promise.all(
    phones.map((phone, at) =>
      phone.open(
        trialLink({
          about,
          aheadMs: Math.round(clocks[at]?.aheadMs ?? 0),
          beginsAt,
          everyMs: EVERY_MS,
          name: `p${String(at + 1).padStart(2, "0")}`,
          ranking,
          relay: `ws://${values.host}:${relay.port}/venue`,
          writeMs: WRITE_MS,
        }),
      ),
    ),
  );
  await until(beginsAt + HARM_MS);
  await harmNow(harm, relay, phones);
  const harmedAt = clock();
  await until(beginsAt + WRITE_MS);
  let lines = await collect(phones);
  for (const end = clock() + TAIL_MS; !isSettled(lines, phones.length) && clock() < end;) {
    await Bun.sleep(3000);
    lines = await collect(phones);
  }
  relay.stop();
  if (harm === "bluetooth") await phones[0]?.bluetooth(true);
  writeFileSync(
    `${directory}${about.replaceAll(" ", "-")}.jsonl`,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  const within = Math.max(...clocks.map(({ withinMs }) => withinMs)).toFixed(1);
  console.error(`${about}: ${String(lines.length)} lines, clocks within ${within} ms`);
  const link = harm === "bluetooth" ? "bluetooth" : "relay";
  return measure(lines, harm === "none" ? undefined : { at: harmedAt, link });
};

const phones = values.phone.map(openPhone);
const harms = HARMS.filter((each) => values.harm.includes(each));
const rankings = (["fixed", "measured"] as const).filter((each) => values.ranking.includes(each));
const found: { readonly names: readonly string[]; readonly runs: Measures[] }[] = [];
for (const harm of harms)
  for (const ranking of rankings) {
    const runs: Measures[] = [];
    // one after the other: the phones are the same ones each time
    for (let run = 1; run <= Number(values.runs); run += 1)
      runs.push(await play(phones, harm, ranking, run));
    found.push({ names: [`${String(phones.length)} phones`, harm, ranking], runs });
  }
console.log(HEAD);
for (const { names, runs } of found) console.log(row(names, runs));
process.exit(0);
