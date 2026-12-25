/**
 * Which way of choosing between transports survives being wrong about them (plan/transports.md).
 * Run: bun plan/tool/transport-simulation.ts [worlds] [first seed]
 *
 * A model, not a measurement. Every radio's true speed, delay, energy and way of failing is drawn
 * at random and hidden; each policy sees only what it would see on a phone, and pays for what
 * then happens. Every policy meets the same worlds, and an oracle that sees the truth is the
 * yardstick. The ranges are estimates, so each is redrawn per world: what holds is a ranking that
 * does not depend on them.
 */
import { scoreRoute } from "../../packages/transport/src/route-scorer.js";

const WORLDS = Number(process.argv[2] ?? 600);
/** Where the seeds start: another start is another set of worlds. */
const FROM = Number(process.argv[3] ?? 0);
const SECONDS = 900;
const PEERS = 3;

const createRandom = (seed: number) => {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const between = (a: number, b: number) => a + (b - a) * next();
  return {
    next,
    between,
    /** Even over orders of magnitude: a radio is as likely ten times slower as ten times faster. */
    scale: (a: number, b: number) => Math.exp(between(Math.log(a), Math.log(b))),
    normal: () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()),
    chance: (p: number) => next() < p,
  };
};
type Random = ReturnType<typeof createRandom>;

/** One radio technology: the range its truth is drawn from, and what today's code says of it. */
interface Tech {
  readonly bps: readonly [number, number];
  readonly delay: readonly [number, number];
  /** Joules to bring it up, watts while it works, and seconds it stays up after. */
  readonly wake: number;
  readonly watts: number;
  readonly tail: number;
  readonly direct: boolean;
  readonly metered: number;
  /** How likely the system reports a live speed for it. */
  readonly reports: number;
  /** Today's constant and flag; absent for a transport an app wrote. */
  readonly nominal?: { readonly bps: number; readonly costly: boolean };
}
const TECHS = {
  ble: { bps: [4e4, 8e5], delay: [0.03, 0.25], wake: 0.02, watts: 0.05, tail: 0.5, direct: true, metered: 0, reports: 0.5, nominal: { bps: 24_000, costly: false } },
  aware: { bps: [5e6, 2e8], delay: [0.005, 0.05], wake: 0.9, watts: 0.9, tail: 2, direct: true, metered: 0, reports: 0.8, nominal: { bps: 8e6, costly: true } },
  lan: { bps: [2e6, 2e8], delay: [0.003, 0.05], wake: 0.15, watts: 0.8, tail: 0.3, direct: true, metered: 0, reports: 0.7, nominal: { bps: 2e7, costly: false } },
  relay: { bps: [3e5, 4e7], delay: [0.04, 0.5], wake: 1.2, watts: 1.3, tail: 5, direct: false, metered: 0.7, reports: 0.7, nominal: { bps: 1e6, costly: false } },
  zigbee: { bps: [1e4, 1e5], delay: [0.02, 0.2], wake: 0.01, watts: 0.06, tail: 0.1, direct: true, metered: 0, reports: 0.5 },
  lora: { bps: [3e2, 2e4], delay: [0.3, 3], wake: 0.02, watts: 0.15, tail: 0.1, direct: true, metered: 0, reports: 0.4 },
  custom: { bps: [1e4, 5e7], delay: [0.01, 0.8], wake: 0.3, watts: 0.5, tail: 1, direct: true, metered: 0.1, reports: 0.3 },
} satisfies Record<string, Tech>;
type Kind = keyof typeof TECHS;

/** The truth about one radio towards one device, second by second. */
interface Path {
  readonly bps: Float64Array;
  readonly up: Uint8Array;
}
interface Radio {
  readonly kind: Kind;
  readonly tech: Tech;
  readonly paths: readonly Path[];
  readonly delay: number;
  readonly loss: number;
  readonly metered: boolean;
  readonly wake: number;
  readonly watts: number;
  /** What whoever wrote the transport typed in. */
  readonly declared: { readonly bps: number; readonly costly: boolean };
  /** How far off the system's live figure is; `undefined` where it gives none. */
  readonly skew: number | undefined;
  /** The power its chip says it uses, roughly; `undefined` where it says nothing. */
  readonly said: { readonly wake: number; readonly watts: number } | undefined;
}
interface Frame {
  readonly at: number;
  readonly bytes: number;
  readonly to: number;
  readonly urgent: boolean;
  readonly cls: number;
}
interface World {
  readonly radios: readonly Radio[];
  readonly frames: readonly Frame[];
  /** What a second, a joule and a metered megabyte are worth to this person right now. */
  readonly worth: { readonly second: number; readonly joule: number; readonly metered: number };
}

const drawPath = (r: Random, base: number, restless: number, failing: number): Path => {
  const bps = new Float64Array(SECONDS);
  const up = new Uint8Array(SECONDS);
  let drift = 0;
  let down = 0;
  for (let t = 0; t < SECONDS; t += 1) {
    drift = 0.97 * drift + restless * r.normal();
    if (down > 0) down -= 1;
    else if (r.chance(failing)) down = Math.round(r.scale(5, 180));
    bps[t] = base * Math.exp(drift);
    up[t] = down > 0 ? 0 : 1;
  }
  return { bps, up };
};

const drawWorld = (seed: number, more: { mistaken?: number; lying?: number; own?: number; reliable?: boolean } = {}): World => {
  const r = createRandom(seed);
  const kinds: Kind[] = ["ble"];
  for (const [kind, p] of [["aware", 0.6], ["lan", 0.5], ["relay", 0.7]] as const) if (r.chance(p)) kinds.push(kind);
  const own = more.own ?? 0.5;
  for (const kind of ["zigbee", "lora", "custom"] as const) if (r.chance(own)) kinds.push(kind);
  if (kinds.length === 1) kinds.push("relay");
  // how often somebody who writes a transport gets a number or a flag wrong, redrawn per world
  const mistaken = more.mistaken ?? r.between(0.1, 0.6);
  const restless = r.between(0.02, 0.18);
  const failing = r.scale(0.0005, 0.02);
  const radios = kinds.map((kind): Radio => {
    const tech: Tech = TECHS[kind];
    const base = r.scale(...tech.bps);
    const watts = tech.watts * r.scale(0.5, 2);
    const honest = { bps: base * r.scale(0.6, 1.6), costly: watts > 0.4 };
    const wrong = r.chance(mistaken);
    const lies = r.chance(more.lying ?? 0);
    const wake = tech.wake * r.scale(0.5, 2);
    const tells = r.chance(0.5);
    const off = r.scale(0.6, 1.6);
    return {
      kind,
      tech,
      delay: r.scale(...tech.delay),
      loss: r.scale(0.001, 0.08) * (more.reliable === true ? 0 : 1),
      metered: r.chance(tech.metered),
      wake,
      watts,
      said: tells ? { wake: wake * off, watts: watts * off } : undefined,
      // a direct link is as good as the distance to that one device
      paths: Array.from({ length: PEERS }, () => drawPath(r, tech.direct ? base * r.scale(0.15, 1.5) : base, restless, failing)),
      declared: tech.nominal ?? (wrong ? { bps: honest.bps * (r.chance(0.5) ? r.scale(3, 40) : 1 / r.scale(3, 40)), costly: !honest.costly } : honest),
      skew: lies ? (r.chance(0.5) ? r.scale(5, 60) : 1 / r.scale(5, 60)) : r.chance(tech.reports) ? r.scale(0.5, 2) : undefined,
    };
  });
  const frames: Frame[] = [];
  for (let t = 1; t < SECONDS - 60; t += 1) {
    if (r.chance(0.18)) frames.push({ at: t + r.next(), bytes: Math.round(r.scale(150, 6000)), to: Math.floor(r.next() * PEERS), urgent: true, cls: 3 });
    // a page of rows, or a piece of a file: both already leave in pieces
    if (r.chance(0.012)) {
      const to = Math.floor(r.next() * PEERS);
      for (let n = 0, all = Math.round(r.scale(1, 40)); n < all; n += 1) frames.push({ at: t + n * 0.01, bytes: 64_000, to, urgent: false, cls: 6 });
    }
  }
  frames.sort((a, b) => a.at - b.at);
  const charging = r.chance(0.3);
  return { radios, frames, worth: { second: 1, joule: charging ? 0 : r.scale(0.05, 1.5), metered: r.scale(0.05, 3) } };
};

/** What a policy knows of one radio towards one device. */
interface Known {
  rate: number;
  sureness: number;
  delay: number;
  failures: number;
  until: number;
  bias: number;
  heard: number;
}
interface Rules {
  readonly name: string;
  readonly say: string;
  /** Uses the shipped scorer over what was typed in. */
  readonly shipped?: true;
  readonly declares?: "speed+power" | "power";
  readonly reads?: true;
  readonly measures?: true;
  /** Learns how far off a radio's own figure is, and corrects it. */
  readonly corrects?: true;
  /** One opinion of a radio, whoever is at the other end. */
  readonly blurred?: true;
  /** Sends a small urgent frame twice where it is unsure. */
  readonly races?: true;
  /** Notices a lost frame by how long an answer takes, whatever else it knows. */
  readonly quick?: true;
  /** Reads how much power a radio really uses, where its chip says. */
  readonly power?: true;
  /** Does not ask the device whether it is charging. */
  readonly unplugged?: true;
  readonly oracle?: true;
}
const POLICIES: readonly Rules[] = [
  { name: "today", say: "numbers typed in, never checked (the code we ship)", shipped: true },
  { name: "today+quick", say: "the same numbers, and a lost frame noticed at once", shipped: true, quick: true },
  { name: "typed-power", say: "speed measured, power typed in (my last proposal)", declares: "power", measures: true },
  { name: "facts-only", say: "believes what the device reports, never checks", reads: true },
  { name: "measure-only", say: "asks the device nothing, measures everything", measures: true },
  { name: "facts+measure", say: "device facts first, corrected by what is measured", reads: true, measures: true, corrects: true },
  { name: "one-opinion", say: "the same, but one score per radio, not per device", reads: true, measures: true, corrects: true, blurred: true },
  { name: "facts+race", say: "the same, and a small note goes out twice when unsure", reads: true, measures: true, corrects: true, races: true },
  { name: "proposal", say: "the same, and power read from the radio where its chip says", reads: true, measures: true, corrects: true, races: true, power: true },
  { name: "no-battery", say: "the proposal, never asking whether the phone is charging", reads: true, measures: true, corrects: true, races: true, power: true, unplugged: true },
  { name: "oracle", say: "knows the truth (cannot be built)", oracle: true },
];

/** Speed and power where nothing at all is known of a radio: the middle of what there is. */
const UNKNOWN = { bps: 3e5, wake: 0.3, watts: 0.4 };
/** What the library ships of the technologies it knows, for the first frames only. */
const FIRST: Partial<Record<Kind, { readonly bps: number; readonly wake: number; readonly watts: number }>> = {
  ble: { bps: 2e5, wake: 0.02, watts: 0.05 },
  aware: { bps: 3e7, wake: 0.9, watts: 0.9 },
  lan: { bps: 2e7, wake: 0.15, watts: 0.8 },
  relay: { bps: 4e6, wake: 1.2, watts: 1.3 },
  zigbee: { bps: 4e4, wake: 0.01, watts: 0.06 },
  lora: { bps: 3e3, wake: 0.02, watts: 0.15 },
};
/** How long silence lasts before a link is called dead: 2.5 keepalives of 5 s, as shipped. */
const SILENT = 12.5;

interface Outcome {
  cost: number;
  joules: number;
  metered: number;
  waits: number[];
  stuck: number;
  /** What the first minute cost, before much could be measured. */
  opening: number;
}

const run = (world: World, rules: Rules, seed: number): Outcome => {
  const r = createRandom(seed);
  const { radios, frames, worth } = world;
  const busy = new Float64Array(radios.length);
  const awake = new Float64Array(radios.length).fill(-1);
  const known = radios.map((radio) =>
    Array.from({ length: PEERS }, (): Known => {
      const first = FIRST[radio.kind] ?? UNKNOWN;
      return { rate: Math.log(first.bps), sureness: 0.5, delay: 0.15, failures: 0.05, until: 0, bias: 0, heard: 0 };
    }),
  );
  const out: Outcome = { cost: 0, joules: 0, metered: 0, waits: [], stuck: 0, opening: 0 };
  const alive = (radio: Radio, to: number, at: number): boolean => radio.paths[to]?.up[Math.min(SECONDS - 1, Math.floor(at))] === 1;
  const truth = (radio: Radio, to: number, at: number): number => radio.paths[to]?.bps[Math.min(SECONDS - 1, Math.floor(at))] ?? 1;
  /** Whether everybody knows a link is gone: it has been silent long enough. */
  const calledDead = (radio: Radio, to: number, at: number): boolean => {
    for (let back = 0; back <= SILENT; back += 1) if (alive(radio, to, Math.max(0, at - back))) return false;
    return true;
  };
  const belief = (n: number, to: number): Known => {
    const row = known[n] ?? [];
    return (rules.blurred === true ? row[0] : row[to]) as Known;
  };
  const speedOf = (radio: Radio, n: number, to: number, at: number): number => {
    const held = belief(n, to);
    const told = rules.reads === true && radio.skew !== undefined ? Math.log(truth(radio, to, at) * radio.skew) - (rules.corrects === true ? held.bias : 0) : undefined;
    if (rules.measures !== true) return told ?? held.rate;
    if (told === undefined) return held.rate;
    // a live figure follows the radio between frames; what was measured says how far to trust it
    const weight = rules.corrects === true ? 2 : 1;
    return (held.rate * held.sureness + told * weight) / (held.sureness + weight);
  };
  const powerOf = (radio: Radio): { wake: number; watts: number } => {
    if (rules.declares === "power") return radio.declared.costly ? { wake: 0.9, watts: 0.9 } : { wake: 0.05, watts: 0.1 };
    if (rules.power === true && radio.said !== undefined) return radio.said;
    return FIRST[radio.kind] ?? UNKNOWN;
  };
  const price = (seconds: number, joules: number, metered: boolean, frame: Frame): number =>
    seconds * worth.second * (frame.urgent ? 1 : 0.05) + joules * (rules.unplugged === true ? 0.3 : worth.joule) + (metered ? (frame.bytes / 1e6) * worth.metered : 0);
  const guess = (radio: Radio, n: number, frame: Frame, at: number): number => {
    const held = belief(n, frame.to);
    if (rules.oracle === true) {
      if (!alive(radio, frame.to, at)) return 1e9;
      const work = (frame.bytes * 8) / truth(radio, frame.to, at);
      const joules = work * radio.watts + (awake[n]! < at ? radio.wake + radio.tech.tail * radio.watts : 0);
      return price(Math.max(0, busy[n]! - at) + work + radio.delay, joules, radio.metered, frame);
    }
    const work = (frame.bytes * 8) / Math.exp(speedOf(radio, n, frame.to, at));
    const power = powerOf(radio);
    const joules = work * power.watts + (awake[n]! < at ? power.wake : 0);
    // whether bytes cost money is a fact the system states, and only one that is read
    const metered = rules.reads === true && radio.metered;
    const failing = Math.min(0.95, held.failures) * 6 + (held.until > at ? 30 : 0);
    return price(Math.max(0, busy[n]! - at) + work + held.delay + failing, joules, metered, frame);
  };
  /** The radios in the order this policy would try them. */
  const order = (frame: Frame, at: number, tried: ReadonlySet<number>): number[] => {
    const open = radios.map((_, n) => n).filter((n) => !tried.has(n) && (rules.oracle === true ? alive(radios[n]!, frame.to, at) : !calledDead(radios[n]!, frame.to, at)));
    const score = new Map(
      open.map((n) => {
        const radio = radios[n]!;
        if (rules.shipped !== true) return [n, guess(radio, n, frame, at)];
        const { bps, costly } = radio.declared;
        const said = { id: radio.kind, online: true, direct: radio.tech.direct, bandwidthBps: bps, costly };
        return [n, -scoreRoute(said, { cls: frame.cls as never, bytes: frame.bytes })];
      }),
    );
    return open.sort((a, b) => score.get(a)! - score.get(b)!);
  };
  /** Sends once; answers when it arrived, or `undefined` with when that was noticed. */
  const send = (n: number, frame: Frame, at: number): { arrived?: number; noticed: number } => {
    const radio = radios[n]!;
    const held = belief(n, frame.to);
    const begins = Math.max(at, frame.urgent ? Math.min(busy[n]!, at + 64_000 * 8 / truth(radio, frame.to, at)) : busy[n]!);
    const work = (frame.bytes * 8) / truth(radio, frame.to, begins);
    const joules = Math.min(work, 60) * radio.watts + (awake[n]! < begins ? radio.wake + radio.tech.tail * radio.watts : 0);
    out.joules += joules;
    if (radio.metered) out.metered += frame.bytes / 1e6;
    out.cost += joules * worth.joule + (radio.metered ? (frame.bytes / 1e6) * worth.metered : 0);
    awake[n] = begins + work + radio.tech.tail;
    const lost = !alive(radio, frame.to, begins) || r.chance(radio.loss);
    const expected = (frame.bytes * 8) / Math.exp(speedOf(radio, n, frame.to, at)) + held.delay;
    // one that measures knows how long an answer should take; the shipped one waits for silence
    const patience = rules.measures === true || rules.oracle === true || rules.quick === true ? Math.min(SILENT, Math.max(1, 3 * expected)) : SILENT;
    if (lost) {
      busy[n] = Math.max(busy[n]!, begins + Math.min(work, patience));
      if (rules.measures === true) {
        held.failures = 0.7 * held.failures + 0.3;
        held.until = begins + patience + 20 * held.failures;
      }
      return { noticed: begins + patience };
    }
    const arrived = begins + work + radio.delay * (1 + 0.3 * Math.abs(r.normal()));
    busy[n] = Math.max(busy[n]!, begins + work);
    if (rules.measures === true) {
      held.failures *= 0.8;
      held.until = 0;
      held.delay = 0.8 * held.delay + 0.2 * (arrived - begins - work);
      // a small frame says how long an answer takes, and next to nothing of how fast a link is
      if (work > 0.02 || frame.bytes > 8000) {
        const seen = Math.log((frame.bytes * 8) / work) + 0.15 * r.normal();
        const step = 1 / Math.min(6, held.sureness + 1);
        held.rate += step * (seen - held.rate);
        held.sureness = Math.min(5, held.sureness + 1);
        if (radio.skew !== undefined && rules.reads === true) {
          const off = Math.log(truth(radio, frame.to, at) * radio.skew) - seen;
          held.bias += (held.heard === 0 ? 1 : 0.3) * (off - held.bias);
          held.heard += 1;
        }
      }
    }
    return { arrived, noticed: arrived };
  };

  for (const frame of frames) {
    let at = frame.at;
    let arrived: number | undefined;
    let tried = new Set<number>();
    for (let turn = 0; turn < 12 && arrived === undefined; turn += 1) {
      const [best, second] = order(frame, at, tried);
      if (best === undefined) {
        // nothing is in reach: it waits where it is, and is offered again
        tried = new Set();
        at += rules.oracle === true ? 1 : 5;
        if (at > SECONDS - 1) break;
        continue;
      }
      const sent = send(best, frame, at);
      const unsure = belief(best, frame.to).failures > 0.12;
      const twin = rules.races === true && frame.urgent && unsure && second !== undefined ? send(second, frame, at) : undefined;
      const both = [sent.arrived, twin?.arrived].filter((each) => each !== undefined);
      if (both.length > 0) arrived = Math.min(...both);
      else {
        at = Math.min(sent.noticed, twin?.noticed ?? Infinity);
        tried.add(best);
      }
    }
    const waited = (arrived ?? SECONDS) - frame.at;
    if (frame.at < 60) out.opening += Math.min(waited, 120) * (frame.urgent ? 1 : 0.05);
    out.cost += Math.min(waited, 120) * worth.second * (frame.urgent ? 1 : 0.05);
    if (frame.urgent) {
      out.waits.push(waited);
      if (waited > 10) out.stuck += 1;
    }
  }
  return out;
};

const at = (sorted: readonly number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
const sorted = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);

const report = (title: string, more: Parameters<typeof drawWorld>[1], policies = POLICIES, worlds = WORLDS): void => {
  const results = new Map(policies.map(({ name }) => [name, [] as Outcome[]]));
  for (let seed = 1; seed <= worlds; seed += 1) {
    const world = drawWorld(FROM + seed, more);
    for (const rules of policies) results.get(rules.name)!.push(run(world, rules, (FROM + seed) * 7919));
  }
  const best = results.get("oracle")!;
  const wins = new Map<string, number>();
  for (let n = 0; n < worlds; n += 1) {
    const [first] = policies.filter(({ oracle }) => oracle !== true).sort((a, b) => results.get(a.name)![n]!.cost - results.get(b.name)![n]!.cost);
    wins.set(first!.name, (wins.get(first!.name) ?? 0) + 1);
  }
  console.log(`\n## ${title} (${worlds} worlds)\n`);
  console.log("| policy | cost vs. perfect, median | worst tenth | best in | small write p50 | p95 | stuck over 10 s | energy vs. perfect | first minute's waiting |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const { name } of policies) {
    const all = results.get(name)!;
    const ratio = sorted(all.map((each, n) => each.cost / best[n]!.cost));
    const waits = sorted(all.flatMap(({ waits: held }) => held));
    const joules = sorted(all.map((each, n) => each.joules / Math.max(best[n]!.joules, 1e-6)));
    const stuck = all.reduce((sum, each) => sum + each.stuck, 0) / waits.length;
    const opening = all.reduce((sum, each) => sum + each.opening, 0) / Math.max(best.reduce((sum, each) => sum + each.opening, 0), 1e-6);
    console.log(
      `| ${name} | ${at(ratio, 0.5).toFixed(2)}x | ${at(ratio, 0.9).toFixed(2)}x | ${(((wins.get(name) ?? 0) / worlds) * 100).toFixed(0)}% | ${at(waits, 0.5).toFixed(2)} s | ${at(waits, 0.95).toFixed(1)} s | ${(stuck * 100).toFixed(1)}% | ${at(joules, 0.5).toFixed(2)}x | ${opening.toFixed(2)}x |`,
    );
  }
};

console.log("# Transport simulation\n");
for (const { name, say } of POLICIES) console.log(`- **${name}**: ${say}`);
report("Everything drawn at random", {});
report("No transport an app wrote", { own: 0 });
report("Every transport's author got it wrong", { mistaken: 1, own: 0.8 });
report("Half of the radios report nonsense", { lying: 0.5, own: 0.8 });
report("Links that never lose a frame while they are up", { reliable: true });
