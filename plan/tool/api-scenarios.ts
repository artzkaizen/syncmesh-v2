/**
 * A second Monte Carlo: not what the API costs to set up (api-simulation.ts), but what happens
 * to people using an app built on it. `bun plan/tool/api-scenarios.ts` prints the tables quoted
 * in plan/api-redesign.md, section 9.
 *
 * Each experiment plays one risk in the proposal against a population of users and devices, for
 * every option that was on the table. Every parameter is a range, not a number: a "world" draws
 * one value from each range, and the tables give the median world and the 5th to 95th
 * percentile across worlds. A result whose range is narrow does not depend on my guesses.
 *
 * These are models of the design, written from the proposal's own semantics. They can show
 * that a choice has a hole and roughly how wide it is. They cannot show a choice is safe.
 */

const createRandom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const SEED = Number(process.env.SEED ?? 20261219);
const WORLDS = Number(process.env.WORLDS ?? 300);
const random = createRandom(SEED);

const uniform = (low: number, high: number) => low + random() * (high - low);
const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
/** A lognormal named by its median and its spread (sigma of the underlying normal). */
const lognormal = (median: number, sigma: number) => median * Math.exp(normal() * sigma);
const exponential = (mean: number) => -mean * Math.log(1 - random());
const chance = (p: number) => random() < p;
const poisson = (mean: number) => {
  // Knuth for small means, a normal for large ones
  if (mean > 30) return Math.max(0, Math.round(mean + normal() * Math.sqrt(mean)));
  const limit = Math.exp(-mean);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= random();
  } while (p > limit);
  return k - 1;
};

const quantile = (values: readonly number[], q: number) =>
  values.toSorted((a, b) => a - b)[Math.floor(q * (values.length - 1))] ?? 0;
const mean = (values: readonly number[]) =>
  values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

/** The median world, and the 5th to 95th percentile across worlds. */
const spread = (values: readonly number[], format: (value: number) => string) =>
  `${format(quantile(values, 0.5))} (${format(quantile(values, 0.05))} to ${format(quantile(values, 0.95))})`;
const percent = (digits = 1) => (value: number) => `${(value * 100).toFixed(digits)}%`;
const number = (digits = 1) => (value: number) => value.toFixed(digits);
const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]) => {
  console.log(row(head));
  console.log(row(head.map(() => "---")));
  for (const cells of rows) console.log(row(cells));
  console.log("");
};

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Runs `world` once per world and collects each named measure. */
const across = <K extends string>(world: () => Record<K, number>): Record<K, number[]> => {
  const collected = {} as Record<K, number[]>;
  for (let w = 0; w < WORLDS; w += 1) {
    const measured = world();
    for (const key of Object.keys(measured) as K[]) (collected[key] ??= []).push(measured[key]);
  }
  return collected;
};

console.log(`seed ${SEED}, ${WORLDS} worlds per experiment\n`);

// ── 1 · Where a write lands (D-4) ─────────────────────────────────────────────────────────────

/**
 * A person in two organizations, sometimes with two tabs open. A write is "misplaced" when it
 * lands in an organization other than the one on the screen it was typed into.
 *
 * session: one active organization per sign-in session, shared by every tab (the proposal as
 *          first written, and how better-auth keeps it).
 * tab:     each tab has its own active organization, seeded from the session; switching in one
 *          tab moves only that tab.
 * explicit: every call carries the id of the screen it is on.
 */
const misplaced = across(() => {
  const multiOrg = uniform(0.3, 0.6);
  const multiTab = uniform(0.2, 0.5);
  const routedByUrl = uniform(0.4, 0.7);
  const switchesPerDay = uniform(2, 10);
  const writesPerDay = uniform(20, 200);
  const dwell = uniform(20, 120);
  /** How long a tab whose URL names another organization stays that way before the person moves on. */
  const staleFor = uniform(60, 600);
  const offlineShare = uniform(0.02, 0.4);
  const users = 4000;
  const workday = 8 * HOUR;

  let writes = 0;
  let wrong = 0;
  let exposedUsers = 0;
  let hitUsers = 0;
  for (let u = 0; u < users; u += 1) {
    const userWrites = poisson(writesPerDay);
    writes += userWrites;
    if (!chance(multiOrg) || !chance(multiTab)) continue;
    exposedUsers += 1;
    // switches made in a tab other than the one being typed in
    const foreign = Array.from({ length: poisson(switchesPerDay / 2) }, () => uniform(0, workday));
    const urlApp = chance(routedByUrl);
    let hit = false;
    for (let w = 0; w < userWrites; w += 1) {
      const at = uniform(0, workday);
      // typed for one organization, sent after another tab moved the session
      const midForm = foreign.some((moved) => moved > at - dwell && moved <= at);
      // the tab's URL still names the old organization, and the app has not followed the session
      const staleTab = urlApp && foreign.some((moved) => moved <= at && at - moved < staleFor);
      if (midForm || staleTab) {
        wrong += 1;
        hit = true;
      }
    }
    if (hit) hitUsers += 1;
  }
  const hitPerDay = hitUsers / Math.max(1, exposedUsers);
  return {
    sessionPer10k: (wrong / Math.max(1, writes)) * 10_000,
    sessionUsersPerMonth: (exposedUsers / users) * (1 - (1 - hitPerDay) ** 22),
    // a switch asks the server under `session`; under `tab` it is local
    sessionSwitchesBlocked: offlineShare,
  };
});

console.log("## 1 · Where a write lands when a person is in two organizations (D-4)\n");
table(
  ["option", "misplaced writes per 10,000", "people hit at least once a month", "switches that fail for lack of a connection"],
  [
    ["one active organization per session, shared by all tabs", spread(misplaced.sessionPer10k, number(1)), spread(misplaced.sessionUsersPerMonth, percent(0)), spread(misplaced.sessionSwitchesBlocked, percent(0))],
    ["an active organization per tab, seeded from the session", "0", "0%", "0%"],
    ["every call carries its screen's id", "0", "0%", "0%"],
  ],
);

// ── 2 · How long access lasts (E6) ────────────────────────────────────────────────────────────

/**
 * What a lifetime costs if a device whose access has run out cannot write. That was the engine's
 * behaviour at the start of 2026-12-19 (run V1 in plan/tool/offline-probe.test.ts) and is what
 * my first pass assumed with a one-hour default. The rules document's O1 removes the block: under
 * it the first table is zero in every cell, and only the second table still depends on the
 * lifetime.
 */
const LIFETIMES = [
  ["1 hour", HOUR],
  ["4 hours", 4 * HOUR],
  ["1 day", DAY],
  ["7 days", 7 * DAY],
  ["30 days", 30 * DAY],
] as const;
/** Offline spells by kind of app: median length and spread. */
const KINDS = [
  ["office web app", 5 * 60, 1.0],
  ["phone app", 15 * 60, 1.5],
  ["field app", 3 * HOUR, 1.2],
] as const;

console.log("## 2 · How long access lasts, against how long devices are offline (E6)\n");
console.log("Share of the time people spend offline during which the app refuses to write, if lapsed access blocks writing:\n");
const blockedRows = LIFETIMES.map(([label, lifetime]) => {
  const cells = KINDS.map(([, median, sigma]) => {
    const perWorld = across(() => {
      const worldMedian = median * uniform(0.5, 2);
      let offline = 0;
      let blocked = 0;
      for (let s = 0; s < 6000; s += 1) {
        const spell = lognormal(worldMedian, sigma);
        // renewed whenever online and under half remains, so a spell starts with half to all of it
        const left = uniform(lifetime / 2, lifetime);
        offline += spell;
        blocked += Math.max(0, spell - left);
      }
      return { share: blocked / offline };
    });
    return spread(perWorld.share, percent(1));
  });
  return [label, ...cells];
});
table(["access lasts", ...KINDS.map(([label]) => label)], blockedRows);

console.log("Hours a removed person's device can go on receiving new data:\n");
const exposureRows = LIFETIMES.map(([label, lifetime]) => {
  const perWorld = across(() => {
    /** How long until some phone near it has been online and heard of the removal. */
    const hearsAfter = uniform(1, 12) * HOUR;
    const nearby: number[] = [];
    const polled: number[] = [];
    for (let s = 0; s < 4000; s += 1) {
      const left = uniform(lifetime / 2, lifetime);
      // offline among phones in range: until its access lapses, or a neighbour learns of the removal
      nearby.push(Math.min(left, exponential(hearsAfter)) / HOUR);
      // online, where the server only finds out at the next renewal (no push)
      polled.push(uniform(0, lifetime / 2) / HOUR);
    }
    return { nearby: mean(nearby), polled: mean(polled) };
  });
  return [label, "seconds", spread(perWorld.polled, number(1)), spread(perWorld.nearby, number(1))];
});
table(
  ["access lasts", "online, server tells it at once (E6)", "online, found only at renewal", "offline, among phones in range"],
  exposureRows,
);

// ── 3 · The owner process stops (D-18) ────────────────────────────────────────────────────────

const failover = across(() => {
  const deploys = uniform(1, 10);
  const crashes = uniform(0, 0.2);
  const open = () => uniform(0.5, 15);
  const reconnect = () => uniform(0.5, 5);
  const clean = () => uniform(0.1, 1) + open() + reconnect();
  const hard = () => uniform(10, 40) + open() + reconnect();
  /** A single process with nothing standing by: the same restart, plus the process starting. */
  const alone = () => uniform(5, 30) + open() + reconnect();
  const requestsPerSecond = uniform(1, 50);
  let owner = 0;
  let ownerPast10 = 0;
  let single = 0;
  let failedHttp = 0;
  const days = 200;
  for (let d = 0; d < days; d += 1) {
    const stops = poisson(deploys);
    const falls = poisson(crashes);
    for (let s = 0; s < stops; s += 1) {
      const gap = clean();
      owner += gap;
      ownerPast10 += Math.max(0, gap - 10);
      single += alone();
      // a process that is not the owner holds a request for 15 seconds before giving up
      failedHttp += Math.max(0, gap - 15) * requestsPerSecond;
    }
    for (let f = 0; f < falls; f += 1) {
      const gap = hard();
      owner += gap;
      ownerPast10 += Math.max(0, gap - 10);
      single += hard() + uniform(5, 30);
      failedHttp += Math.max(0, gap - 15) * requestsPerSecond;
    }
  }
  return {
    ownerSeconds: owner / days,
    singleSeconds: single / days,
    notYet: ownerPast10 / days / DAY,
    failedHttp: failedHttp / days,
  };
});

console.log("## 3 · The process that runs sync stops: deploys and crashes (D-18)\n");
table(
  ["measure", "per day"],
  [
    ["seconds with no server answering sync, one owner and a standby", spread(failover.ownerSeconds, number(0))],
    ["the same, a single process and no standby", spread(failover.singleSeconds, number(0))],
    ["writes whose `accepted({ within: 10 s })` says NotYet because of it", spread(failover.notYet, percent(3))],
    ["HTTP calls that fail, if a non-owner holds each for 15 s", spread(failover.failedHttp, number(0))],
  ],
);

// ── 4 · Old builds meet a new kind of event (E2, E3, E16) ─────────────────────────────────────

const fleet = across(() => {
  const nativeShare = uniform(0.3, 0.7);
  const webMean = uniform(2, 12) * HOUR;
  const nativeMedian = uniform(1.5, 6) * DAY;
  const never = uniform(0.03, 0.08);
  const horizon = 60 * DAY;
  const devices = 5000;
  let oldDeviceTime = 0;
  const updates: number[] = [];
  for (let d = 0; d < devices; d += 1) {
    const native = chance(nativeShare);
    const at = native ? (chance(never) ? Number.POSITIVE_INFINITY : lognormal(nativeMedian, 1.2)) : exponential(webMean);
    updates.push(at);
    oldDeviceTime += Math.min(at, horizon);
  }
  const sorted = updates.toSorted((a, b) => a - b);
  const reach = (share: number) => (sorted[Math.floor(share * (devices - 1))] ?? Number.POSITIVE_INFINITY) / DAY;
  return {
    oldShare: oldDeviceTime / (devices * horizon),
    to90: reach(0.9),
    to95: Math.min(reach(0.95), 999),
    neverShare: never * nativeShare,
  };
});

console.log("## 4 · Old app builds meet an event they were not written for (E2, E3, E16)\n");
console.log("Over the 60 days after the server starts writing the new kind of event:\n");
table(
  ["measure", "value"],
  [
    ["device-days spent on an old build", spread(fleet.oldShare, percent(0))],
    ["days until 90% of devices have updated", spread(fleet.to90, number(1))],
    ["days until 95% have updated (999 = never)", spread(fleet.to95, number(0))],
    ["devices that never update", spread(fleet.neverShare, percent(1))],
  ],
);
console.log(
  "What an old build does with the event decides what those device-days mean: if it ignores the\nnew field it judges the write as the server's and reaches a different verdict from new builds;\nif it parks what it cannot read, it is only missing those rows until it updates.\n",
);

// ── 5 · An admin who is in every workspace (D-25) ─────────────────────────────────────────────

const volume = across(() => {
  const workspacesMedian = uniform(4, 15);
  const rowsMedian = uniform(2000, 12_000);
  const rowBytes = uniform(250, 800);
  const opened = uniform(0.1, 0.3);
  const megabytesPerSecond = uniform(0.5, 4);
  const overGigabyteAll: number[] = [];
  const overGigabyteOpened: number[] = [];
  const firstSyncAll: number[] = [];
  const firstSyncOpened: number[] = [];
  for (let o = 0; o < 3000; o += 1) {
    const workspaces = Math.max(1, Math.round(lognormal(workspacesMedian, 1.2)));
    let all = 0;
    let some = 0;
    for (let w = 0; w < workspaces; w += 1) {
      const bytes = lognormal(rowsMedian, 1.6) * rowBytes;
      all += bytes;
      if (chance(opened)) some += bytes;
    }
    overGigabyteAll.push(all > 1e9 ? 1 : 0);
    overGigabyteOpened.push(some > 1e9 ? 1 : 0);
    firstSyncAll.push(all / 1e6 / megabytesPerSecond / 60);
    firstSyncOpened.push(some / 1e6 / megabytesPerSecond / 60);
  }
  return {
    overAll: mean(overGigabyteAll),
    overOpened: mean(overGigabyteOpened),
    p95All: quantile(firstSyncAll, 0.95),
    p95Opened: quantile(firstSyncOpened, 0.95),
  };
});

console.log("## 5 · What an organization admin's device holds, when a role reaches every workspace (D-25)\n");
table(
  ["a device holds", "admins over 1 GB", "first sync, slowest 5% of admins (minutes)"],
  [
    ["every workspace its access covers", spread(volume.overAll, percent(1)), spread(volume.p95All, number(0))],
    ["the workspaces the person has opened", spread(volume.overOpened, percent(1)), spread(volume.p95Opened, number(0))],
  ],
);

// ── 6 · Waiting for the server's answer (D-13) ────────────────────────────────────────────────

const waiting = across(() => {
  const offline = uniform(0.03, 0.4);
  const poor = uniform(0.05, 0.25);
  const within = { two: 0, ten: 0, minute: 0 };
  const writes = 20_000;
  for (let w = 0; w < writes; w += 1) {
    const roll = random();
    const answer =
      roll < offline ? exponential(uniform(10, 240) * 60) : roll < offline + poor ? uniform(1, 12) : uniform(0.05, 0.4);
    if (answer <= 2) within.two += 1;
    if (answer <= 10) within.ten += 1;
    if (answer <= 60) within.minute += 1;
  }
  return { two: within.two / writes, ten: within.ten / writes, minute: within.minute / writes };
});

console.log("## 6 · How long the server's answer to a write takes (D-13)\n");
table(
  ["the write's `accepted` has an answer within", "share of writes"],
  [
    ["2 seconds", spread(waiting.two, percent(0))],
    ["10 seconds", spread(waiting.ten, percent(0))],
    ["60 seconds", spread(waiting.minute, percent(0))],
    ["never, if the wait had no limit and the screen awaited it", spread(waiting.minute.map((value) => 1 - value), percent(0))],
  ],
);

// ── 7 · Settings that ship by mistake (D-10, D-17) ────────────────────────────────────────────

const mistakes = across(() => {
  /** Deployments where the environment does not say "production". */
  const unmarked = uniform(0.1, 0.35);
  /** Projects that reach a first deploy with the development sign-in still in the code. */
  const leftIn = uniform(0.03, 0.15);
  /** Teams that restore a production dump somewhere less guarded within a year. */
  const dumps = uniform(0.3, 0.8);
  return {
    openByEnvironment: unmarked * leftIn,
    openByLoopback: 0,
    keyInDump: dumps,
    keyInEnvironment: 0,
  };
});

console.log("## 7 · Settings that ship by mistake (D-10, D-17)\n");
table(
  ["choice", "projects exposed"],
  [
    ["`devAuth()` refused when the environment says production", spread(mistakes.openByEnvironment, percent(1))],
    ["`devAuth()` answers only this machine", "0%"],
    ["the signing key in the database: a restored dump carries it (per year)", spread(mistakes.keyInDump, percent(0))],
    ["the signing key from the environment in production", "0%"],
  ],
);

// ── 8 · Offline work refused because the row changed meanwhile ────────────────────────────────

/**
 * A technician updates a job all day with no connection. The rule is the natural one,
 * `update: eq(row.assigneeId, user.id)`. A dispatcher reassigns some jobs meanwhile. Every update
 * to a reassigned job is refused when the phone syncs.
 */
const refusedWork = across(() => {
  const jobsPerDay = uniform(3, 10);
  const updatesPerJob = uniform(4, 20);
  const reassigned = uniform(0.03, 0.2);
  const offlineShare = uniform(0.3, 0.9);
  let updates = 0;
  let refused = 0;
  let hitDays = 0;
  const days = 4000;
  for (let d = 0; d < days; d += 1) {
    const jobs = poisson(jobsPerDay);
    let hit = false;
    for (let j = 0; j < jobs; j += 1) {
      const made = poisson(updatesPerJob);
      updates += made;
      if (!chance(reassigned)) continue;
      // the reassignment lands at a random point of the job; work after it, done offline, is refused
      const after = Math.round(made * random() * offlineShare);
      refused += after;
      if (after > 0) hit = true;
    }
    if (hit) hitDays += 1;
  }
  return { share: refused / Math.max(1, updates), days: hitDays / days };
});

console.log("## 8 · A day of offline work, and a rule over a column somebody else can change\n");
table(
  ["rule on the job", "updates refused at sync", "working days on which a technician loses something"],
  [
    ["`update: eq(row.assigneeId, user.id)`", spread(refusedWork.share, percent(1)), spread(refusedWork.days, percent(0))],
    ["work recorded as new rows the technician owns (`insert` only)", "0%", "0%"],
  ],
);

// ── 9 · A unique index on a synced table ──────────────────────────────────────────────────────

/**
 * Two people make a row with the same value in a uniquely indexed column (a per-project number,
 * a slug, a label name) before either has seen the other's. A device's copy has no such index, so
 * both writes succeed locally. On the server the second insert breaks the index, which today
 * fails the whole step as a storage error and is offered again for ever.
 */
const collisions = across(() => {
  const people = Math.round(uniform(3, 40));
  const makesPerDay = uniform(1, 12);
  /** Seconds between making a row and every other device having it. */
  const lag = chance(0.5) ? uniform(1, 10) : uniform(60, 4 * HOUR);
  /** Numbers taken from a counter the device reads locally: the next number is the same for all. */
  const window = 8 * HOUR;
  let collided = 0;
  const days = 3000;
  for (let d = 0; d < days; d += 1) {
    const times = Array.from({ length: poisson(people * makesPerDay) }, () => uniform(0, window)).toSorted((a, b) => a - b);
    let hit = false;
    for (let i = 1; i < times.length; i += 1) {
      const gap = (times[i] ?? 0) - (times[i - 1] ?? 0);
      if (gap < lag) hit = true;
    }
    if (hit) collided += 1;
  }
  return { perDay: collided / days };
});

console.log("## 9 · A unique index on a synced table, with numbers taken on the device\n");
table(
  ["how the unique value is chosen", "days with at least one collision"],
  [
    ["the next number, read from the device's own copy", spread(collisions.perDay, percent(0))],
    ["made by the server afterwards (`server.watch`), or a random id", "0%"],
  ],
);

// ── 10 · The server's list of refused writes is 128 long ──────────────────────────────────────

/**
 * The engine keeps what it refused in memory, 128 entries per reason, oldest dropped
 * (`packages/engine/src/quarantine.ts`). On a device that is plenty. On a server it is shared by
 * every organization.
 */
const evictions = across(() => {
  const organizations = Math.round(lognormal(200, 1.2));
  const devicesEach = uniform(3, 30);
  /** Refused writes per device per day: stale access, a row changed meanwhile, a clock. */
  const perDevice = uniform(0.02, 0.5);
  const perDay = organizations * devicesEach * perDevice;
  return { perDay, fills: 128 / perDay };
});

console.log("## 10 · The server's memory of refused writes holds 128\n");
table(
  ["measure", "value"],
  [
    ["refused writes arriving at one server per day", spread(evictions.perDay, number(0))],
    ["days until the list is full and starts forgetting", spread(evictions.fills, number(2))],
  ],
);

// ── 11 · A short job takes over sync ──────────────────────────────────────────────────────────

/**
 * If every process that needs `server.api` is started with the same code, a nightly job, an
 * import or a queue worker is also a candidate to run sync. It takes over when the owner
 * restarts while it is running, and stops minutes later.
 */
const jobs = across(() => {
  const restartsPerDay = uniform(1, 10);
  /** Share of the day some short-lived process with the server code is running. */
  const running = uniform(0.02, 0.3);
  /** Processes that are meant to own sync and are waiting: more of them makes the job less likely to win. */
  const standbys = Math.round(uniform(0, 3));
  let taken = 0;
  let outage = 0;
  const days = 3000;
  for (let d = 0; d < days; d += 1) {
    const restarts = poisson(restartsPerDay);
    for (let r = 0; r < restarts; r += 1) {
      if (chance(running) && chance(1 / (standbys + 1))) {
        taken += 1;
        // devices move to the job, the job exits, devices move again
        outage += uniform(5, 40) * 2;
      }
    }
  }
  return { perMonth: (taken / days) * 30, seconds: (outage / days) * 30 };
});

console.log("## 11 · A short-lived job becomes the process that runs sync (D-18)\n");
table(
  ["measure", "per month"],
  [
    ["times a job takes over sync", spread(jobs.perMonth, number(1))],
    ["extra seconds with every device reconnecting twice", spread(jobs.seconds, number(0))],
    ["the same, when jobs call the owner and never run sync", "0"],
  ],
);

// ── 12 · A browser that clears its storage ────────────────────────────────────────────────────

/**
 * Safari deletes a site's script-writable storage after seven days without a visit, unless the
 * site is installed. A person whose last visit ended with unsent writes loses them.
 */
const eviction = across(() => {
  const safari = uniform(0.15, 0.35);
  /** Visits end with something unsent: closed the lid offline, a refused sign-in. */
  const endsUnsent = uniform(0.005, 0.05);
  const gapMedian = uniform(0.5, 3) * DAY;
  let visits = 0;
  let lost = 0;
  let cleared = 0;
  for (let v = 0; v < 60_000; v += 1) {
    if (!chance(safari)) continue;
    visits += 1;
    const gap = lognormal(gapMedian, 1.3);
    if (gap < 7 * DAY) continue;
    cleared += 1;
    if (chance(endsUnsent)) lost += 1;
  }
  return { cleared: cleared / Math.max(1, visits), lost: (lost / Math.max(1, visits)) * 1000 };
});

console.log("## 12 · A browser that clears storage after seven days away\n");
table(
  ["measure", "value"],
  [
    ["Safari visits that find the device's copy gone", spread(eviction.cleared, percent(1))],
    ["visits per 1,000 that lose unsent writes with it", spread(eviction.lost, number(2))],
  ],
);

// ── 13 · Two builds of the app in two tabs ────────────────────────────────────────────────────

const builds = across(() => {
  const deploysPerDay = uniform(1, 10);
  /** How long a tab stays open without a reload. */
  const tabLife = uniform(2, 48) * HOUR;
  const secondTab = uniform(0.2, 0.5);
  // a person has an old tab if a deploy happened during its life, and opens a new one
  const oldTab = 1 - Math.exp((-deploysPerDay * tabLife) / DAY);
  return { mixed: oldTab * secondTab };
});

console.log("## 13 · An old tab and a new tab after a deploy, sharing one copy\n");
table(
  ["measure", "value"],
  [["people who, on a given day, have two builds of the app open on one device", spread(builds.mixed, percent(0))]],
);

// ══ Section 15 of plan/api-redesign.md: the areas designed after the review ══════════════════
//
// Experiments 14 to 23 play the designs for restore, erasure, key rotation, adoption, files,
// moves, nested partitions and the one-copy server. They are appended, so the draws of 1 to 13
// are unchanged.

const MINUTE = 60;
const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

// ── 14 · A restored server that numbers its writes where it left off ─────────────────────────

/**
 * The server's database goes back to a backup. Devices hold server writes made after it. If the
 * server writes again under the same key and "last number plus one" before a device that holds
 * the lost writes has joined, two different events share one id and nothing notices.
 *
 * today:   one key, numbered from the log, nothing checked.
 * checked: one key, and the start refuses to number when the database's identity changed
 *          (a new cluster or timeline) or the operator ran a restore command.
 * perStart: a signing key made at each start, vouched by the root key: no number is ever reused.
 */
const forks = across(() => {
  const authorRate = lognormal(0.2, 1.5);
  const evidenceAfter = uniform(2, 120);
  const identityChanges = uniform(0.4, 0.9);
  const declared = uniform(0.3, 0.8);
  const restores = 4000;
  let today = 0;
  let checked = 0;
  let events = 0;
  for (let r = 0; r < restores; r += 1) {
    const authored = poisson(Math.min(2000, authorRate * exponential(evidenceAfter)));
    if (authored === 0) continue;
    today += 1;
    events += authored;
    if (!chance(identityChanges) && !chance(declared)) checked += 1;
  }
  return { today: today / restores, checked: checked / restores, events: events / Math.max(1, today) };
});

console.log("## 14 · A restore that leaves two different events under one id\n");
table(
  ["how the server numbers its own writes", "restores that fork"],
  [
    ["one key, last number plus one (today)", spread(forks.today, percent(0))],
    ["one key, start checks the database's identity and a restore command", spread(forks.checked, percent(1))],
    ["a signing key per start", "0% by construction"],
  ],
);
table(["measure", "value"], [["events sharing an id with a lost one, in a restore that forks", spread(forks.events, number(0))]]);

// ── 15 · What a signing key per start costs ───────────────────────────────────────────────────

/**
 * Every start that writes in an organization adds one author to that organization's positions.
 * Each author is about 36 bytes in the positions two devices exchange when they meet.
 */
const authors = across(() => {
  const startsPerWeek = uniform(1, 30);
  const writesIn = uniform(0.02, 0.6);
  const devices = lognormal(40, 1);
  const serverKeys = (days: number) => (startsPerWeek * days * writesIn) / 7;
  return {
    devices,
    forever: serverKeys(730),
    trimmed: serverKeys(90),
    bytesForever: 36 * (devices + serverKeys(730)),
    bytesTrimmed: 36 * (devices + serverKeys(90)),
    bytesOneKey: 36 * (devices + 1),
  };
});

console.log("## 15 · Authors in one organization after two years, with a signing key per start\n");
table(
  ["measure", "value"],
  [
    ["device authors", spread(authors.devices, number(0))],
    ["server keys, nothing trimmed", spread(authors.forever, number(0))],
    ["server keys, history trimmed to 90 days", spread(authors.trimmed, number(0))],
    ["positions exchanged on meeting, one server key (KB)", spread(authors.bytesOneKey.map((b) => b / KIB), number(1))],
    ["the same, a key per start, nothing trimmed (KB)", spread(authors.bytesForever.map((b) => b / KIB), number(1))],
    ["the same, a key per start, trimmed to 90 days (KB)", spread(authors.bytesTrimmed.map((b) => b / KIB), number(1))],
  ],
);

// ── 16 · What comes back after a restore ──────────────────────────────────────────────────────

/**
 * Writes the server had accepted and then lost come back only from devices that still hold the
 * signed event. `keep` is how long a device keeps a signed event after the server accepted it.
 */
const KEEP = [
  ["dropped as soon as the server has it", 0],
  ["1 day", DAY],
  ["7 days", 7 * DAY],
  ["30 days", 30 * DAY],
] as const;

const recovered = across(() => {
  const continuous = uniform(0.3, 0.8);
  const repairAfter = uniform(1, 24) * HOUR;
  const holders = uniform(0.5, 4);
  const onlineNow = uniform(0.3, 0.7);
  const returnMedian = uniform(1, 12) * HOUR;
  const never = uniform(0.01, 0.05);
  const lost = 4000;
  const back = KEEP.map(() => 0);
  const gone = KEEP.map(() => 0);
  for (let e = 0; e < lost; e += 1) {
    const backupAge = chance(continuous) ? uniform(0, 5 * MINUTE) : uniform(0, DAY);
    const age = uniform(0, backupAge) + repairAfter;
    let soonest = Infinity;
    for (let h = 1 + poisson(holders); h > 0; h -= 1) {
      const returns = chance(onlineNow) ? uniform(0, 10 * MINUTE) : chance(never) ? Infinity : lognormal(returnMedian, 1.5);
      soonest = Math.min(soonest, returns);
    }
    KEEP.forEach(([, keep], index) => {
      const held = keep > age;
      if (held && soonest < DAY) back[index] = (back[index] ?? 0) + 1;
      if (!held || soonest === Infinity) gone[index] = (gone[index] ?? 0) + 1;
    });
  }
  return {
    back0: (back[0] ?? 0) / lost,
    back1: (back[1] ?? 0) / lost,
    back7: (back[2] ?? 0) / lost,
    back30: (back[3] ?? 0) / lost,
    gone0: (gone[0] ?? 0) / lost,
    gone1: (gone[1] ?? 0) / lost,
    gone7: (gone[2] ?? 0) / lost,
    gone30: (gone[3] ?? 0) / lost,
  };
});

console.log("## 16 · Accepted writes lost in a restore: what devices bring back\n");
table(
  ["a device keeps a signed event for", "back within a day", "never back"],
  [
    [KEEP[0][0], spread(recovered.back0, percent(0)), spread(recovered.gone0, percent(0))],
    [KEEP[1][0], spread(recovered.back1, percent(0)), spread(recovered.gone1, percent(0))],
    [KEEP[2][0], spread(recovered.back7, percent(0)), spread(recovered.gone7, percent(1))],
    [KEEP[3][0], spread(recovered.back30, percent(0)), spread(recovered.gone30, percent(1))],
  ],
);

// ── 17 · A notice from the key holder: an erasure, a new signing key ─────────────────────────

/**
 * How long until a device has heard. `server` counts only a device's own connection to the
 * server; `carried` also counts hearing it from another device that already has.
 */
const HORIZONS = [
  ["1 hour", HOUR],
  ["1 day", DAY],
  ["7 days", 7 * DAY],
  ["14 days", 14 * DAY],
  ["30 days", 30 * DAY],
  ["90 days", 90 * DAY],
] as const;

const heard = across(() => {
  const onlineNow = uniform(0.3, 0.7);
  const returnMedian = uniform(0.5, 4) * DAY;
  const never = uniform(0.01, 0.05);
  /** Meetings a day with a device that has already heard: none in an office app, several in a crew. */
  const meetings = chance(0.5) ? 0 : uniform(0.1, 3);
  const devices = 4000;
  const server = HORIZONS.map(() => 0);
  const carried = HORIZONS.map(() => 0);
  for (let d = 0; d < devices; d += 1) {
    const lost = chance(never);
    const direct = lost ? Infinity : chance(onlineNow) ? uniform(0, 10 * MINUTE) : lognormal(returnMedian, 1.4);
    const neighbour = lost || meetings === 0 ? Infinity : exponential(DAY / meetings);
    HORIZONS.forEach(([, horizon], index) => {
      if (direct <= horizon) server[index] = (server[index] ?? 0) + 1;
      if (Math.min(direct, neighbour) <= horizon) carried[index] = (carried[index] ?? 0) + 1;
    });
  }
  const measured: Record<string, number> = {};
  HORIZONS.forEach(([label], index) => {
    measured[`server ${label}`] = (server[index] ?? 0) / devices;
    measured[`carried ${label}`] = (carried[index] ?? 0) / devices;
  });
  return measured;
});

console.log("## 17 · Devices that have heard a notice from the key holder\n");
table(
  ["after", "from the server only", "also carried by other devices"],
  HORIZONS.map(([label]) => [
    label,
    spread(heard[`server ${label}`] ?? [], percent(1)),
    spread(heard[`carried ${label}`] ?? [], percent(1)),
  ]),
);

// ── 18 · Taking in a table that already has rows ──────────────────────────────────────────────

/**
 * Rows a second for the ordinary write path are from bench/README.md (about 1,000 to 2,000 on
 * Postgres). The bulk path's rate is my estimate and is not measured.
 */
const adoption = across(() => {
  const oneByOne = uniform(150, 600);
  const batched = uniform(800, 2000);
  const bulk = uniform(5000, 30000);
  const apps = 400;
  const seconds = { one: [] as number[], batch: [] as number[], bulk: [] as number[] };
  for (let a = 0; a < apps; a += 1) {
    const rows = lognormal(200_000, 2.2);
    seconds.one.push(rows / oneByOne);
    seconds.batch.push(rows / batched);
    seconds.bulk.push(rows / bulk);
  }
  const over = (values: readonly number[]) => values.filter((value) => value > 10 * MINUTE).length / apps;
  return {
    oneMedian: quantile(seconds.one, 0.5) / MINUTE,
    batchMedian: quantile(seconds.batch, 0.5) / MINUTE,
    bulkMedian: quantile(seconds.bulk, 0.5) / MINUTE,
    oneOver: over(seconds.one),
    batchOver: over(seconds.batch),
    bulkOver: over(seconds.bulk),
    bulkWorst: quantile(seconds.bulk, 0.95) / MINUTE,
  };
});

console.log("## 18 · Minutes to take in a table that already has rows\n");
table(
  ["path", "median app (minutes)", "apps that take over 10 minutes"],
  [
    ["one event per row, ordinary path", spread(adoption.oneMedian, number(1)), spread(adoption.oneOver, percent(0))],
    ["1,000 rows per event, ordinary path", spread(adoption.batchMedian, number(1)), spread(adoption.batchOver, percent(0))],
    ["1,000 rows per event, bulk path", spread(adoption.bulkMedian, number(1)), spread(adoption.bulkOver, percent(0))],
  ],
);
table(["measure", "value"], [["bulk path, the 95th percentile app (minutes)", spread(adoption.bulkWorst, number(0))]]);

// ── 19 · When a device fetches a file ─────────────────────────────────────────────────────────

/**
 * A person opens a row with a photo while offline. A miss is finding the row and no bytes.
 * The budget is 2 GB of fetched files, newest kept.
 */
const fetching = across(() => {
  const sizeMedian = uniform(0.3, 2) * MIB;
  const meanSize = sizeMedian * Math.exp(0.5);
  const openedBefore = uniform(0.05, 0.3);
  const everOpened = uniform(0.05, 0.3);
  /** Bytes still on their way when the device went offline. */
  const lag = uniform(0.01, 0.08);
  /** How strongly offline opens favour recent rows: 1 is evenly, 4 is nearly all recent. */
  const recency = uniform(1.5, 4);
  const budget = 2 * GIB;
  const devices = 2000;
  const stored = { demand: [] as number[], row: [] as number[], capped: [] as number[] };
  let cappedMiss = 0;
  let overBudget = 0;
  for (let d = 0; d < devices; d += 1) {
    const total = lognormal(2000, 1.2) * meanSize;
    stored.demand.push(total * everOpened);
    stored.row.push(total);
    stored.capped.push(Math.min(total, budget));
    if (total > budget) overBudget += 1;
    cappedMiss += lag + (total > budget ? (1 - budget / total) ** recency : 0);
  }
  return {
    demandMiss: 1 - openedBefore,
    rowMiss: lag,
    cappedMiss: cappedMiss / devices,
    demandStored: quantile(stored.demand, 0.5) / GIB,
    rowStored: quantile(stored.row, 0.5) / GIB,
    rowWorst: quantile(stored.row, 0.95) / GIB,
    overBudget: overBudget / devices,
  };
});

console.log("## 19 · Opening a file with no connection\n");
table(
  ["when a device fetches a file", "offline opens that find no bytes", "stored on the median device (GB)"],
  [
    ["when something asks for it", spread(fetching.demandMiss, percent(0)), spread(fetching.demandStored, number(2))],
    ["with its row, no limit", spread(fetching.rowMiss, percent(0)), spread(fetching.rowStored, number(2))],
    ["with its row, newest first, within 2 GB", spread(fetching.cappedMiss, percent(0)), "at most 2"],
  ],
);
table(
  ["measure", "value"],
  [
    ["devices whose files exceed 2 GB with no limit", spread(fetching.overBudget, percent(0))],
    ["stored on the 95th percentile device with no limit (GB)", spread(fetching.rowWorst, number(1))],
  ],
);

// ── 20 · Sending a file over a connection that drops ──────────────────────────────────────────

/**
 * whole:   one file in one frame, as today: over 8 MiB it cannot be sent, and a drop starts over.
 * chunked: 256 KiB at a time, continuing where it stopped.
 */
const sending = across(() => {
  const rate = (lognormal(3, 0.8) * 1_000_000) / 8;
  const dropsPerHour = uniform(1, 20);
  const sizeMedian = uniform(1.5, 5) * MIB;
  const files = 3000;
  const window = 30 * MINUTE;
  const reconnect = 5;
  let tooLarge = 0;
  let whole = 0;
  let chunked = 0;
  for (let f = 0; f < files; f += 1) {
    const size = lognormal(sizeMedian, 1.6);
    const needs = size / rate;
    const drops = poisson(Math.min(400, (needs * dropsPerHour) / HOUR));
    if (needs + drops * reconnect <= window) chunked += 1;
    if (size > 8 * MIB) {
      tooLarge += 1;
      continue;
    }
    for (let clock = 0; clock < window; ) {
      const gap = exponential(HOUR / dropsPerHour);
      if (gap >= needs) {
        if (clock + needs <= window) whole += 1;
        break;
      }
      clock += gap + reconnect;
    }
  }
  return { tooLarge: tooLarge / files, whole: whole / files, chunked: chunked / files };
});

console.log("## 20 · Files sent within 30 minutes over a mobile connection\n");
table(
  ["how a file travels", "sent within 30 minutes"],
  [
    ["whole, in one frame (today)", spread(sending.whole, percent(0))],
    ["in chunks, continuing after a drop", spread(sending.chunked, percent(0))],
  ],
);
table(["measure", "value"], [["files over 8 MiB, which cannot be sent whole at all", spread(sending.tooLarge, percent(0))]]);

// ── 21 · An edit made offline to a row that has moved ─────────────────────────────────────────

/**
 * refuse:  the late edit is refused and shown to its author.
 * forward: the server applies it where the row now is, when its author may write there.
 * copy:    a move is a delete and an insert under a new id: the late edit is refused, and every
 *          row that pointed at the old id now points at nothing.
 */
const moves = across(() => {
  const editsPerDay = lognormal(1, 1);
  const offlineShare = uniform(0.05, 0.5);
  const offlineHours = uniform(0.5, 8);
  const inDestination = uniform(0.3, 0.9);
  const references = uniform(0, 8);
  const count = 5000;
  let late = 0;
  let forwarded = 0;
  let dangling = 0;
  for (let m = 0; m < count; m += 1) {
    const edits = poisson((editsPerDay * offlineShare * offlineHours) / 24);
    late += edits;
    for (let e = 0; e < edits; e += 1) if (chance(inDestination)) forwarded += 1;
    dangling += poisson(references);
  }
  return {
    refuse: (late / count) * 1000,
    forward: ((late - forwarded) / count) * 1000,
    dangling: (dangling / count) * 1000,
  };
});

console.log("## 21 · Per 1,000 moves of a row to another partition\n");
table(
  ["how a move is made", "late edits lost", "rows left pointing at an id that is gone"],
  [
    ["same id, late edits refused", spread(moves.refuse, number(0)), "0"],
    ["same id, late edits forwarded where their author may write", spread(moves.forward, number(0)), "0"],
    ["delete and insert under a new id", spread(moves.refuse, number(0)), spread(moves.dangling, number(0))],
  ],
);

// ── 22 · A new access format and builds that do not know it ───────────────────────────────────

/**
 * Nested partitions and a role per partition need a new access format. A build that cannot read
 * an author's access sets that author's writes aside.
 *
 * everyone: every access record is issued in the new format from the day the server is updated.
 * lowest:   the server issues the oldest format that can say what the access is, and both
 *           formats when an old one can say part of it.
 */
const formats = across(() => {
  const updateMedian = uniform(2, 10) * DAY;
  const neverUpdates = uniform(0.01, 0.05);
  const nestedApps = uniform(0.1, 0.3);
  const days = 60;
  const devices = 4000;
  let blind = 0;
  for (let d = 0; d < devices; d += 1) {
    const updates = chance(neverUpdates) ? Infinity : lognormal(updateMedian, 1.2);
    const old = Math.min(days * DAY, updates);
    // authors' access is re-issued in the new format as it is renewed, within the lifetime
    blind += Math.max(0, old - uniform(0, 7 * DAY));
  }
  const share = blind / (devices * days * DAY);
  return { everyone: share, lowest: 0, nestedOnly: share * nestedApps };
});

console.log("## 22 · Device-days in the first 60 on which a device sees nothing new from others\n");
table(
  ["how access is issued", "device-days blind, all apps"],
  [
    ["the new format for everyone at once", spread(formats.everyone, percent(1))],
    ["the new format only for apps that nest, no old format beside it", spread(formats.nestedOnly, percent(1))],
    ["the oldest format that can say it, both where an old one says part", "0% for partitions an old build can read"],
  ],
);

// ── 23 · A new device's first sync ────────────────────────────────────────────────────────────

/**
 * replay: every event since the organization began, as a room serves today.
 * state:  the rows as they stand, vouched by the server, then the events after them.
 * Fold rates are from bench/README.md; the install rate is my estimate.
 */
const firstSync = across(() => {
  const network = (uniform(1, 20) * 1_000_000) / 8;
  const eventsPerRow = uniform(3, 30);
  const foldRate = uniform(1500, 13000);
  const installRate = uniform(5000, 30000);
  const eventBytes = uniform(200, 800);
  const rowBytes = uniform(200, 1500);
  const organizations = 600;
  const replay: number[] = [];
  const state: number[] = [];
  for (let o = 0; o < organizations; o += 1) {
    const rows = lognormal(20_000, 1.5);
    const events = rows * eventsPerRow;
    replay.push((events * eventBytes) / network + events / foldRate);
    state.push((rows * rowBytes) / network + rows / installRate);
  }
  const over = (values: readonly number[]) => values.filter((value) => value > MINUTE).length / organizations;
  return {
    replayMedian: quantile(replay, 0.5),
    stateMedian: quantile(state, 0.5),
    replayWorst: quantile(replay, 0.95) / MINUTE,
    stateWorst: quantile(state, 0.95) / MINUTE,
    replayOver: over(replay),
    stateOver: over(state),
  };
});

console.log("## 23 · A new device's first sync of one organization\n");
table(
  ["what the server sends", "median (seconds)", "95th percentile (minutes)", "over a minute"],
  [
    [
      "every event since the start (today)",
      spread(firstSync.replayMedian, number(0)),
      spread(firstSync.replayWorst, number(1)),
      spread(firstSync.replayOver, percent(0)),
    ],
    [
      "the rows as they stand, then what is newer",
      spread(firstSync.stateMedian, number(1)),
      spread(firstSync.stateWorst, number(1)),
      spread(firstSync.stateOver, percent(0)),
    ],
  ],
);
