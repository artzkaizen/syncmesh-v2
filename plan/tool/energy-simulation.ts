/**
 * Is one battery switch for every radio enough, or does each radio need its own treatment?
 * `bun plan/tool/energy-simulation.ts [seed]`
 *
 * A radio has no single cost: it searches, stays linked, is raised and sends, each at its own.
 * The ranges are wide guesses around old published figures, drawn anew for each of 5,000 people, so
 * only the order of the rules means something, and never the joules.
 */
let state = Number(process.argv[2] ?? 1) * 7919 + 1;
const random = (): number => {
  state = (state * 48_271) % 2_147_483_647;
  return state / 2_147_483_647;
};
const between = (a: number, b: number): number => a + (b - a) * random();
const spread = (a: number, b: number): number => a * (b / a) ** random();
const DAY = 86_400;

interface Radio {
  /** Watts while it listens without a break, and while a link is up and quiet. */
  readonly search: number;
  readonly linked: number;
  readonly send: number;
  /** Joules and seconds to raise it for one transfer, and seconds it stays up after one. */
  readonly raise: number;
  readonly raiseTime: number;
  readonly tail: number;
  readonly speed: number;
}
const bluetooth = (): Radio => ({ search: spread(0.03, 0.25), linked: spread(0.001, 0.015), send: spread(0.04, 0.2), raise: 0.05, raiseTime: 0.5, tail: 0.5, speed: spread(1e5, 1.2e6) });
const directWifi = (): Radio => ({ search: spread(0.2, 1.2), linked: spread(0.08, 0.5), send: spread(0.4, 1.3), raise: spread(1, 8), raiseTime: between(1, 7), tail: between(1, 6), speed: spread(2e7, 3e8) });

interface Day {
  readonly ble: Radio;
  readonly wifi: Radio;
  readonly meetings: readonly number[];
  readonly notes: number;
  readonly files: readonly number[];
  readonly opened: number;
}
const day = (): Day => ({
  ble: bluetooth(),
  wifi: directWifi(),
  meetings: Array.from({ length: Math.floor(between(1, 6)) }, () => between(600, 7200)),
  notes: Math.floor(spread(5, 400)),
  files: Array.from({ length: Math.floor(between(0, 8)) }, () => spread(2e5, 5e7)),
  opened: Math.floor(between(5, 25)),
});
interface Outcome {
  readonly joules: number;
  /** Seconds a note waits when the other phone just came near, and a file takes to arrive. */
  readonly meet: number;
  readonly file: number;
}
const sum = (all: readonly number[]): number => all.reduce((a, b) => a + b, 0);
const sending = (radio: Radio, bytes: number): number => (bytes * 8) / radio.speed;

/** Both radios treated alike: search this share of the day, and stay linked while somebody is there. */
const alike = (share: number, cycle: number) => (d: Day): Outcome => {
  const near = sum(d.meetings);
  const seconds = sum(d.files.map((bytes) => sending(d.wifi, bytes)));
  return {
    joules: share * DAY * (d.ble.search + d.wifi.search) + near * (d.ble.linked + d.wifi.linked) + seconds * d.wifi.send + d.notes * 0.02 * d.wifi.send,
    meet: share === 1 ? 0.5 : cycle / 2,
    file: d.files.length === 0 ? 0 : seconds / d.files.length,
  };
};
/** One radio waits, the other is raised for what is big. `swapped` has it the wrong way round. */
const eachItsOwn = ({ swapped = false, together = false } = {}) => (d: Day): Outcome => {
  const [waits, carries] = swapped ? [d.wifi, d.ble] : [d.ble, d.wifi];
  const near = sum(d.meetings);
  const searching = 0.05 * (DAY - 0.75 * near) + 10 * d.opened;
  let [joules, seconds] = [searching * waits.search + near * waits.linked, 0];
  // notes that wait for each other leave five at a time
  joules += (d.notes / (together ? 5 : 1)) * (waits.raise + 0.1 * waits.send);
  for (const bytes of d.files) {
    const alone = sending(waits, bytes);
    const raised = carries.raiseTime + sending(carries, bytes);
    const cost = carries.raise + (sending(carries, bytes) + carries.tail) * carries.send;
    if (alone < 2 * carries.raiseTime || alone < raised) [joules, seconds] = [joules + alone * waits.send, seconds + alone];
    else [joules, seconds] = [joules + cost, seconds + raised];
  }
  return { joules, meet: 5, file: d.files.length === 0 ? 0 : seconds / d.files.length };
};
const rules: Record<string, (d: Day) => Outcome> = {
  "today: everything always on": alike(1, 0),
  "one switch for all, 'balanced' (a tenth)": alike(0.1, 5),
  "one switch for all, 'save' (a fiftieth)": alike(0.02, 60),
  "each radio its own job": eachItsOwn(),
  "the same, and small notes leave together": eachItsOwn({ together: true }),
  "each its own job, but the wrong one waits": eachItsOwn({ swapped: true }),
};
const at = (all: readonly number[], share: number): number =>
  [...all].sort((a, b) => a - b)[Math.floor(all.length * share)] ?? 0;
const days = Array.from({ length: 5000 }, day);
const best = days.map((d) => Math.min(...Object.values(rules).map((rule) => rule(d).joules)));
console.log("energy against the best of these (middle | worst tenth) | first note after meeting | a file takes, middle");
for (const [name, rule] of Object.entries(rules)) {
  const all = days.map(rule);
  const ratio = all.map((each, i) => each.joules / (best[i] ?? 1));
  const files = all.filter((_, i) => (days[i]?.files.length ?? 0) > 0).map((each) => each.file);
  console.log(`  ${name.padEnd(44)} ${at(ratio, 0.5).toFixed(1).padStart(6)}x | ${at(ratio, 0.9).toFixed(1).padStart(6)}x | ${(all[0]?.meet ?? 0).toFixed(0).padStart(3)} s | ${at(files, 0.5).toFixed(1)} s`);
}
