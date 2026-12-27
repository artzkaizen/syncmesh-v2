/**
 * An event, and four ways to run its mesh: what each costs a phone, and who is left out.
 *
 *   bun plan/tool/crowd-laws.ts
 *
 * People stand, walk, arrive and leave on a field. Every phone has Bluetooth, some are on the
 * event's Wi-Fi as well. A note goes from phone to phone over the links there are at that second.
 * No client runs here: this is what the rules do, at a size no computer could run the clients of.
 */
const RANGE = 15;
const HOP = 0.15;
/** An announcement is changed no more often than this many seconds. */
const SAID_EVERY = 15;
const BLE = { want: 3, most: 4 };
const WIFI = { want: 7, most: 8 };

type Design = "each radio alone" | "one neighbourhood" | "and looks for islands";
interface Scene {
  readonly name: string;
  readonly people: number;
  readonly side: number;
  /** Of them on one of the event's Wi-Fi networks. */
  readonly onWifi: number;
  readonly networks: number;
  /** Shares of all people that walk, and that leave and come each minute. */
  readonly walking: number;
  readonly turnover: number;
  /** Notes a minute, from everybody together. */
  readonly notes: number;
  /** Two crowds, that come near each other after a third of the time. */
  readonly meet?: boolean;
}
interface Phone {
  x: number;
  y: number;
  vx: number;
  vy: number;
  here: boolean;
  wifi: number;
  ble: Set<number>;
  lan: Set<number>;
  /** Notes it holds, by when each came. */
  has: Map<number, number>;
  /** When it came: what was written before is its past, and no delay. */
  came: number;
  /** What it says in the air of what it holds, which is some seconds old. */
  says: number;
  probe: number;
  pause: number;
}

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** What a phone holds, in one number that fits an announcement; without what is still on its way. */
const mark = (p: Phone, now: number): number => {
  let sum = 0;
  for (const [n, t] of p.has) if (t < now - 8) sum = (sum + Math.imul(n + 1, 0x9e3779b1)) & 0xffff;
  return sum;
};
/** The sizes of the groups that hang together by `ways`. */
const groups = (count: number, ways: (at: number) => Iterable<number>, here: (at: number) => boolean) => {
  const group = new Array<number>(count).fill(-1);
  const sizes: number[] = [];
  for (let from = 0; from < count; from += 1) {
    if (group[from] !== -1 || !here(from)) continue;
    const stack = [from];
    group[from] = sizes.length;
    let size = 0;
    for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
      size += 1;
      for (const b of ways(at))
        if (group[b] === -1 && here(b)) {
          group[b] = sizes.length;
          stack.push(b);
        }
    }
    sizes.push(size);
  }
  return { group, sizes };
};

const run = (scene: Scene, design: Design, seed: number, seconds = 240) => {
  const r = random(seed);
  const place = (at: number) => {
    const left = scene.meet !== true || at < scene.people / 2;
    const [w, off] = scene.meet === true ? [scene.side / 2 - 30, left ? 0 : scene.side / 2 + 30] : [scene.side, 0];
    return { x: off + r() * w, y: r() * scene.side };
  };
  const phones: Phone[] = Array.from({ length: scene.people }, (_, at) => ({
    ...place(at),
    vx: 0,
    vy: 0,
    here: true,
    wifi: r() < scene.onWifi ? Math.floor(r() * scene.networks) : -1,
    ble: new Set(),
    lan: new Set(),
    has: new Map(),
    came: 0,
    says: 0,
    probe: 0,
    pause: 10,
  }));
  for (const p of phones)
    if (r() < scene.walking) [p.vx, p.vy] = [(r() - 0.5) * 2, (r() - 0.5) * 2];
  const count = { ble: 0, lan: 0, dials: 0, useless: 0, probes: 0, copies: 0, people: 0, cut: 0 };
  const born = new Map<number, { at: number; by: number; alive: number }>();
  let note = 0;

  const cut = (a: number, b: number, over: "ble" | "lan"): void => {
    phones[a]?.[over].delete(b);
    phones[b]?.[over].delete(a);
  };
  const tie = (a: number, b: number, over: "ble" | "lan"): void => {
    phones[a]?.[over].add(b);
    phones[b]?.[over].add(a);
    count.dials += 1;
  };
  const leave = (at: number): void => {
    const p = phones[at];
    if (p === undefined) return;
    for (const b of p.ble) cut(at, b, "ble");
    for (const b of p.lan) cut(at, b, "lan");
    p.here = false;
  };
  const cell = (v: number): number => Math.floor(v / RANGE);
  const late: number[] = [];

  for (let now = 0; now < seconds; now += 1) {
    for (const [at, p] of phones.entries()) if ((at + now) % SAID_EVERY === 0) p.says = mark(p, now);
    const grid = new Map<string, number[]>();
    for (const [at, p] of phones.entries()) {
      if (!p.here) {
        if (r() < scene.turnover / 60) {
          Object.assign(p, place(at), { here: true, has: new Map(), came: now, probe: 0, pause: 10 });
        } else continue;
      } else if (r() < scene.turnover / 60) {
        leave(at);
        continue;
      }
      if (scene.meet === true && now > seconds / 3 && now < seconds / 3 + 40)
        p.x += at < scene.people / 2 ? 0.8 : -0.8;
      p.x = Math.min(scene.side, Math.max(0, p.x + p.vx));
      p.y = Math.min(scene.side, Math.max(0, p.y + p.vy));
      const key = `${String(cell(p.x))} ${String(cell(p.y))}`;
      grid.set(key, [...(grid.get(key) ?? []), at]);
    }
    const nets = new Map<number, number[]>();
    for (const [at, p] of phones.entries())
      if (p.here && p.wifi >= 0) nets.set(p.wifi, [...(nets.get(p.wifi) ?? []), at]);
    const near = (at: number): number[] => {
      const p = phones[at];
      if (p === undefined) return [];
      const out: number[] = [];
      for (let dx = -1; dx <= 1; dx += 1)
        for (let dy = -1; dy <= 1; dy += 1)
          for (const b of grid.get(`${String(cell(p.x) + dx)} ${String(cell(p.y) + dy)}`) ?? []) {
            const q = phones[b];
            if (b !== at && q !== undefined && (q.x - p.x) ** 2 + (q.y - p.y) ** 2 < RANGE ** 2) out.push(b);
          }
      return out;
    };
    // links that walked apart
    for (const [at, p] of phones.entries())
      for (const b of p.ble) {
        const q = phones[b];
        if (q !== undefined && (q.x - p.x) ** 2 + (q.y - p.y) ** 2 > (RANGE * 1.3) ** 2) cut(at, b, "ble");
      }
    const pick = (list: readonly number[]): number | undefined => list[Math.floor(r() * list.length)];
    for (const [at, p] of phones.entries()) {
      if (!p.here) continue;
      if (p.wifi >= 0 && p.lan.size < WIFI.want) {
        const open = (nets.get(p.wifi) ?? []).filter((b) => b !== at && !p.lan.has(b) && (phones[b]?.lan.size ?? 9) < WIFI.most);
        const b = pick(open);
        if (b !== undefined) tie(at, b, "lan");
      }
      const joined = design !== "each radio alone" && p.lan.size > 0;
      /** Reached over the network already, by itself or through the others on it. */
      const elsewhere = (b: number): boolean => joined && phones[b]?.wifi === p.wifi;
      if (p.ble.size < BLE.want) {
        const all = near(at).filter((b) => !p.ble.has(b));
        const strangers = all.filter((b) => !elsewhere(b));
        // on a network with everybody, a phone waits to be asked by who is not
        const looking = !joined;
        const open = strangers.filter((b) => (phones[b]?.ble.size ?? 9) < BLE.most);
        const b = looking ? (pick(open) ?? (p.ble.size === 0 && p.lan.size === 0 ? pick(strangers) : undefined)) : undefined;
        if (b !== undefined) {
          const q = phones[b];
          if (q !== undefined && q.ble.size >= BLE.most) {
            const out = pick([...q.ble]);
            if (out !== undefined) cut(b, out, "ble");
          }
          tie(at, b, "ble");
        }
      }
      if (design === "and looks for islands" && (p.probe += 1) >= p.pause) {
        const around = near(at).filter((b) => !p.ble.has(b) && !elsewhere(b));
        // one of all that hear the same, and not all of them
        if (r() < 3 / Math.max(3, around.length)) {
          const mine = mark(p, now);
          const other = pick(around.filter((b) => (phones[b] ?? p).says !== mine));
          if (other !== undefined) {
            const q = phones[other];
            count.probes += 1;
            const useful = q !== undefined && ([...q.has].some(([n, t]) => t < now - 8 && !p.has.has(n)) || [...p.has].some(([n, t]) => t < now - 8 && !q.has.has(n)));
            p.pause = useful ? 5 : Math.min(300, p.pause * 2);
            if (useful && q !== undefined) {
              for (const [x, y] of [[at, p], [other, q]] as const)
                if (y.ble.size >= BLE.most) {
                  const out = pick([...y.ble]);
                  if (out !== undefined) cut(x, out, "ble");
                }
              tie(at, other, "ble");
            } else count.useless += 1;
          }
        }
        p.probe = 0;
      }
    }
    // notes: written, and passed on as far as a second goes
    for (let n = 0; n < scene.notes / 60; n += 1)
      if (scene.notes / 60 >= 1 || r() < scene.notes / 60) {
        const by = Math.floor(r() * phones.length);
        const p = phones[by];
        if (p?.here !== true || now > seconds - 40) continue;
        p.has.set(note, now);
        born.set(note, { at: now, by, alive: 0 });
        note += 1;
      }
    let edge = phones.flatMap((p, at) => (p.here ? [at] : []));
    for (let step = 0; step < 1 / HOP && edge.length > 0; step += 1) {
      const next = new Set<number>();
      for (const at of edge) {
        const p = phones[at];
        if (p === undefined) continue;
        for (const b of [...p.ble, ...p.lan]) {
          const q = phones[b];
          if (q === undefined || q.has.size >= note) continue;
          for (const n of p.has.keys())
            if (!q.has.has(n)) {
              q.has.set(n, now + step * HOP);
              count.copies += 1;
              const from = born.get(n);
              if (from !== undefined && from.at > q.came) late.push(now + step * HOP - from.at);
              next.add(b);
            }
        }
      }
      edge = [...next];
    }
    if (now > 20 && now % 5 === 0) {
      const here = (at: number): boolean => phones[at]?.here === true;
      const mesh = groups(phones.length, (at) => [...(phones[at]?.ble ?? []), ...(phones[at]?.lan ?? [])], here);
      const could = groups(phones.length, (at) => [...near(at), ...((phones[at]?.wifi ?? -1) >= 0 ? (nets.get(phones[at]?.wifi ?? -1) ?? []) : [])], here);
      // the largest group of the mesh within each group there could be: everybody else is cut off
      const largest = new Map<number, number>();
      for (const [at, g] of mesh.group.entries())
        if (g >= 0) largest.set(could.group[at] ?? -1, Math.max(largest.get(could.group[at] ?? -1) ?? 0, mesh.sizes[g] ?? 0));
      count.people += could.sizes.reduce((a, b) => a + b, 0);
      count.cut += could.sizes.reduce((a, b) => a + b, 0) - [...largest.values()].reduce((a, b) => a + b, 0);
    }
    count.ble += phones.reduce((sum, p) => sum + p.ble.size, 0);
    count.lan += phones.reduce((sum, p) => sum + p.lan.size, 0);
  }
  late.sort((a, b) => a - b);
  const at = (share: number): number => late[Math.floor(late.length * share)] ?? NaN;
  const minutes = (scene.people * seconds) / 60;
  return {
    half: at(0.5),
    most: at(0.95),
    cut: count.cut / Math.max(1, count.people),
    ble: count.ble / scene.people / seconds,
    lan: count.lan / scene.people / seconds,
    dials: count.dials / minutes,
    probes: count.probes / minutes,
    useless: count.useless / minutes,
  };
};

const calm = { networks: 1, notes: 20, onWifi: 0, turnover: 0, walking: 0 };
const scenes: readonly Scene[] = [
  { ...calm, name: "party, 60 people", people: 60, side: 25, walking: 0.3 },
  { ...calm, name: "festival, 1000, half on two Wi-Fis", people: 1000, side: 150, onWifi: 0.5, networks: 2, walking: 0.3, turnover: 0.02 },
  { ...calm, name: "two crowds of 300 meet", people: 600, side: 260, meet: true },
  { ...calm, name: "protest, 2000, coming and going", people: 2000, side: 220, walking: 0.6, turnover: 0.1 },
  { ...calm, name: "office, 200, on two Wi-Fis", people: 200, side: 60, onWifi: 1, networks: 2 },
  { ...calm, name: "two crowds of 300 meet, 5 notes a second", people: 600, side: 260, meet: true, notes: 300 },
  { ...calm, name: "office, 200, on two Wi-Fis, 5 notes a second", people: 200, side: 60, onWifi: 1, networks: 2, notes: 300 },
  { ...calm, name: "school, 400, all on Wi-Fi", people: 400, side: 100, onWifi: 1, networks: 1, walking: 0.3 },
];
const designs: readonly Design[] = ["each radio alone", "one neighbourhood", "and looks for islands"];
const lines = [
  "| Scene | Design | Half have a note after | 95% | Cut off | Bluetooth links | Wi-Fi links | Dials a minute | Probes a minute (in vain) |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
];
for (const scene of scenes)
  for (const design of designs) {
    const all = [1, 2].map((seed) => run(scene, design, seed));
    const mean = (of: (each: (typeof all)[number]) => number): number => all.reduce((sum, each) => sum + of(each), 0) / all.length;
    lines.push(
      `| ${scene.name} | ${design} | ${mean((e) => e.half).toFixed(1)} s | ${mean((e) => e.most).toFixed(1)} s | ${(100 * mean((e) => e.cut)).toFixed(1)}% | ${mean((e) => e.ble).toFixed(1)} | ${mean((e) => e.lan).toFixed(1)} | ${mean((e) => e.dials).toFixed(2)} | ${mean((e) => e.probes).toFixed(2)} (${mean((e) => e.useless).toFixed(2)}) |`,
    );
    console.log(lines.at(-1));
  }
lines.push("", "The same crowd, larger: 1 person on 8 square metres, 1 in 5 walking.", "", "| People | Half have a note after | 95% | Cut off | Links each | Dials a minute, each |", "| --- | --- | --- | --- | --- | --- |");
for (const people of [50, 200, 800, 3200]) {
  const e = run({ ...calm, name: "", people, side: Math.sqrt(people * 8), walking: 0.2 }, "and looks for islands", 1, 120);
  lines.push(`| ${String(people)} | ${e.half.toFixed(1)} s | ${e.most.toFixed(1)} s | ${(100 * e.cut).toFixed(1)}% | ${e.ble.toFixed(1)} | ${e.dials.toFixed(2)} |`);
  console.log(lines.at(-1));
}
await Bun.write(new URL("crowd-laws.out.md", import.meta.url), `${lines.join("\n")}\n`);
