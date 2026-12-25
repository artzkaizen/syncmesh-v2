/**
 * Two decisions a transport layer keeps making, tried on made-up phones.
 * `bun plan/tool/transport-decisions.ts [seed]`
 *
 * 1. A file waits and only Bluetooth is up. Is it worth raising Wi-Fi, and when?
 * 2. Signal strength jumps about. Which of two devices is nearer, and is one walking away?
 */
let state = Number(process.argv[2] ?? 1) * 7919 + 1;
const random = (): number => {
  state = (state * 48_271) % 2_147_483_647;
  return state / 2_147_483_647;
};
const between = (a: number, b: number): number => a + (b - a) * random();
const spread = (a: number, b: number): number => a * (b / a) ** random();
const normal = (): number => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
const at = (all: number[], share: number): number =>
  all.toSorted((a, b) => a - b)[Math.floor(all.length * share)] ?? 0;

// --- 1. raising Wi-Fi. Estimates: Bluetooth 0.1-1.4 Mbit/s, Wi-Fi 20-300, 1-8 s to raise, one
// try in five fails after its whole wait; energy in joules. What a wait of a second is worth is
// redrawn too, so no answer hangs on it.
interface Case {
  size: number;
  ble: number;
  wifi: number;
  setup: number;
  works: boolean;
  usual: number;
}
/** Seconds after the start at which Wi-Fi is asked for; `Infinity` is never. */
type Rule = (c: Case) => number;
const rules: Record<string, Rule> = {
  "never, stay on Bluetooth": () => Infinity,
  "always, at once": () => 0,
  "files over 1 MB (a fixed limit)": (c) => (c.size > 1e6 ? 0 : Infinity),
  "when it saves time": (c) => ((c.size * 8) / c.ble > c.usual ? 0 : Infinity),
  "when it saves twice the wait": (c) => ((c.size * 8) / c.ble > 2 * c.usual ? 0 : Infinity),
  "after waiting as long as it takes to raise": (c) => c.usual,
  "knows everything": (c) => {
    const alone = cost(c, Infinity);
    return cost(c, 0) < alone ? 0 : Infinity;
  },
};
let worth = 1;
const cost = (c: Case, when: number): number => {
  const alone = (c.size * 8) / c.ble;
  // Bluetooth keeps carrying while Wi-Fi comes up
  if (when >= alone) return alone * worth + alone * 0.03;
  const up = when + c.setup;
  if (!c.works || up >= alone)
    return alone * worth + alone * 0.03 + Math.min(c.setup, alone - when) * 0.8;
  const left = c.size * 8 - c.ble * up;
  const done = up + left / c.wifi;
  return done * worth + done * 0.03 + (c.setup + left / c.wifi) * 0.8 + 2;
};
const ratios = new Map(Object.keys(rules).map((name): [string, number[]] => [name, []]));
for (let i = 0; i < 20_000; i += 1) {
  worth = spread(0.05, 5);
  const setup = between(1, 8);
  const c: Case = {
    size: spread(2e3, 1e8),
    ble: spread(1e5, 1.4e6),
    wifi: spread(2e7, 3e8),
    setup,
    works: random() > 0.2,
    // what this phone learned from earlier tries: right to within a half
    usual: setup * between(0.5, 1.5),
  };
  const best = Math.min(cost(c, 0), cost(c, Infinity));
  for (const [name, rule] of Object.entries(rules)) ratios.get(name)?.push(cost(c, rule(c)) / best);
}
console.log("Raising Wi-Fi: cost against a phone that knows everything (typical | average | worst tenth)");
for (const [name, all] of ratios)
  console.log(
    `  ${name.padEnd(46)} ${at(all, 0.5).toFixed(2)} | ${(all.reduce((a, b) => a + b, 0) / all.length).toFixed(2)} | ${at(all, 0.9).toFixed(2)}`,
  );

// --- 2. signal. Ten readings a second for a minute; two devices whose real strength is 3 dB apart,
// readings off by 4 dB (published: 1.3-5.8). Then one walks away at 1 dB a second.
const reading = { raw: [1, 0], smooth: [0.1, 0], "smooth, and only on a clear difference": [0.1, 6] };
console.log("\nSignal: which of two devices is nearer, and noticing one that walks away");
for (const [name, [weight = 1, margin = 0]] of Object.entries(reading)) {
  const [flips, noticed]: [number[], number[]] = [[], []];
  for (let i = 0; i < 1000; i += 1) {
    let [a, b, picked, turned] = [-70, -73, 0, 0];
    for (let tick = 0; tick < 600; tick += 1) {
      a += weight * (-70 + 4 * normal() - a);
      b += weight * (-73 + 4 * normal() - b);
      const now = picked === 0 ? (b > a + margin ? 1 : 0) : a > b + margin ? 0 : 1;
      if (now !== picked) turned += 1;
      picked = now;
    }
    flips.push(turned);
    [a, b] = [-70, -73];
    let tick = 0;
    for (; tick < 600 && !(b > a + margin); tick += 1) {
      a += weight * (-70 - tick / 10 + 4 * normal() - a);
      b += weight * (-73 + 4 * normal() - b);
    }
    noticed.push(tick / 10);
  }
  console.log(
    `  ${name.padEnd(46)} changes its mind ${at(flips, 0.5)} times a minute; notices after ${at(noticed, 0.5).toFixed(1)} s`,
  );
}
