/**
 * A Monte Carlo over the apps people build on syncmesh and the API choices on the table.
 * `bun plan/tool/api-simulation.ts` prints the tables quoted in plan/api-redesign.md.
 *
 * What it is: a decision model, not a measurement. An app is a random draw of features. Every
 * API choice has a cost for that app: lines of setup the developer writes that are not their
 * feature, names they must learn, the chance of a failure nobody is told about, and whether the
 * app can be built at all. The costs of today's API are anchored to counts taken from the four
 * apps in this repo (see CALIBRATION). The costs of the other options are estimates.
 *
 * What the random part buys: every prior (how common a kind of app is), every cost and every
 * trap probability is itself uncertain, so each "world" redraws all of them. A choice that wins
 * in nearly every world does not depend on my guesses; one that wins in half of them does.
 */

// ── randomness ────────────────────────────────────────────────────────────────────────────────

/** mulberry32: small, seeded, good enough for a decision model. */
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
const WORLDS = Number(process.env.WORLDS ?? 400);
const APPS_PER_WORLD = Number(process.env.APPS ?? 500);
const random = createRandom(SEED);

const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
/** A multiplier around 1: `spread` 0.35 means roughly 0.5x to 2x. */
const wobble = (spread: number) => Math.exp(normal() * spread);
const uniform = (low: number, high: number) => low + random() * (high - low);
/** Marsaglia-Tsang, for the Dirichlet draw over each prior. */
const gamma = (shape: number): number => {
  if (shape < 1) return gamma(shape + 1) * random() ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = normal();
    const v = (1 + c * x) ** 3;
    if (v > 0 && Math.log(random()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
};

// ── the apps ──────────────────────────────────────────────────────────────────────────────────

/** How common each kind of app is. My estimates; each world redraws them (CONCENTRATION). */
const PRIORS = {
  host: { elysia: 0.25, hono: 0.25, next: 0.2, node: 0.1, bun: 0.1, none: 0.1 },
  database: { postgresDrizzle: 0.5, postgresOther: 0.15, sqlite: 0.2, edge: 0.15 },
  auth: { betterAuth: 0.45, jwt: 0.25, custom: 0.15, none: 0.15 },
  tenancy: { personal: 0.15, workspace: 0.45, nested: 0.2, perRecord: 0.12, timed: 0.08 },
  client: { web: 0.45, native: 0.2, both: 0.35 },
} as const;

/** Yes/no features and how often an app has them. */
const FLAGS = {
  serverLogic: 0.6, // a call only the server may answer
  serverWrites: 0.5, // jobs, webhooks, routes that write for a member
  restConsumers: 0.3, // somebody calls the API without the client library
  presence: 0.3,
  files: 0.4,
  documents: 0.15,
  nearby: 0.15, // Bluetooth or LAN between devices
  roleChanges: 0.6, // members removed or re-roled while devices are out
  multiInstance: 0.25, // more than one server process
  brownfield: 0.5, // existing tables, snake_case columns
  manyScreens: 0.6, // more than twenty call sites
  secondOrg: 0.5, // one person in two workspaces with different roles
} as const;

/** How firmly a world holds to PRIORS: 20 lets a 0.25 prior range over about 0.1 to 0.45. */
const CONCENTRATION = 20;

type Choice<K extends keyof typeof PRIORS> = keyof (typeof PRIORS)[K];
type Flag = keyof typeof FLAGS;

interface App {
  readonly host: Choice<"host">;
  readonly database: Choice<"database">;
  readonly auth: Choice<"auth">;
  readonly tenancy: Choice<"tenancy">;
  readonly client: Choice<"client">;
  readonly has: Readonly<Record<Flag, boolean>>;
  readonly tables: number;
  readonly procedures: number;
  readonly callSites: number;
}

const web = (app: App) => app.client !== "native";
const native = (app: App) => app.client !== "web";
const peerOnly = (app: App) => app.host === "none";

interface World {
  readonly priors: { readonly [K in keyof typeof PRIORS]: Record<string, number> };
  readonly flags: Record<Flag, number>;
  /** One multiplier per (axis, option, measure): this world's opinion of that estimate. */
  readonly cost: (key: string) => number;
  /** What a name to learn, a silent failure and an impossible app are worth, in setup lines. */
  readonly perConcept: number;
  readonly perTrap: number;
  readonly perBlocked: number;
}

const drawWorld = (): World => {
  const priors = Object.fromEntries(
    Object.entries(PRIORS).map(([dimension, weights]) => {
      const drawn = Object.entries(weights).map(
        ([option, weight]) => [option, gamma(weight * CONCENTRATION)] as const,
      );
      const total = drawn.reduce((sum, [, value]) => sum + value, 0);
      return [dimension, Object.fromEntries(drawn.map(([option, value]) => [option, value / total]))];
    }),
  ) as World["priors"];
  const flags = Object.fromEntries(
    Object.entries(FLAGS).map(([flag, p]) => {
      const yes = gamma(p * CONCENTRATION);
      return [flag, yes / (yes + gamma((1 - p) * CONCENTRATION))];
    }),
  ) as Record<Flag, number>;
  const multipliers = new Map<string, number>();
  return {
    priors,
    flags,
    cost: (key) => {
      const known = multipliers.get(key);
      if (known !== undefined) return known;
      const drawn = wobble(key.endsWith(":trap") ? 0.5 : 0.35);
      multipliers.set(key, drawn);
      return drawn;
    },
    perConcept: uniform(3, 10),
    perTrap: uniform(50, 300),
    perBlocked: 1000,
  };
};

const pick = <T extends string>(weights: Record<string, number>): T => {
  let roll = random();
  for (const [option, weight] of Object.entries(weights)) {
    roll -= weight;
    if (roll <= 0) return option as T;
  }
  return Object.keys(weights).at(-1) as T;
};

const drawApp = (world: World): App => {
  const host = pick<App["host"]>(world.priors.host);
  const has = Object.fromEntries(
    Object.entries(world.flags).map(([flag, p]) => [flag, random() < p]),
  ) as Record<Flag, boolean>;
  const serverless = host === "none";
  const tenancy = pick<App["tenancy"]>(world.priors.tenancy);
  const tables = Math.max(1, Math.round(Math.exp(1.6 + normal() * 0.8)));
  const procedures = Math.round(tables * uniform(2, 5));
  return {
    host,
    database: pick(world.priors.database),
    // a mesh with no server has no sign-in service to ask
    auth: serverless ? "none" : pick(world.priors.auth),
    tenancy,
    client: serverless ? "native" : pick(world.priors.client),
    has: {
      ...has,
      serverLogic: has.serverLogic && !serverless,
      serverWrites: has.serverWrites && !serverless,
      restConsumers: has.restConsumers && !serverless,
      multiInstance: has.multiInstance && !serverless,
      nearby: has.nearby || serverless,
      roleChanges: has.roleChanges && tenancy !== "personal",
      secondOrg: has.secondOrg && tenancy !== "personal",
    },
    tables,
    procedures,
    callSites: Math.round(procedures * (has.manyScreens ? uniform(3, 8) : uniform(1, 2))),
  };
};

// ── the choices ───────────────────────────────────────────────────────────────────────────────

interface Cost {
  /** Setup lines that are not the app's feature. */
  readonly lines: number;
  /** Names to learn: imports, option keys, conventions. */
  readonly concepts: number;
  /** Chance of a wrong result or an open door that nothing reports. */
  readonly trap?: number;
  /** The app cannot be built this way. */
  readonly blocked?: boolean;
}

interface Option {
  readonly key: string;
  readonly label: string;
  readonly cost: (app: App) => Cost;
}

interface Axis {
  readonly key: string;
  readonly question: string;
  readonly applies?: (app: App) => boolean;
  /** `today` is what ships; `pick` is what plan/api-redesign.md proposes. */
  readonly today: string;
  readonly pick: string;
  readonly options: readonly Option[];
}

const NOTHING = { lines: 0, concepts: 0 } satisfies Cost;

const AXES: readonly Axis[] = [
  {
    key: "packages",
    question: "How many packages does an app install and import from?",
    today: "many",
    pick: "one",
    options: [
      // notes imports from 12 packages, issues from 20; half a concept each
      { key: "many", label: "one package per layer (today)", cost: (app) => ({ lines: 0, concepts: 6 + (native(app) ? 2 : 0) + (app.has.nearby ? 2 : 0), trap: 0.04 }) },
      { key: "one", label: "one package, entry points by role", cost: (app) => ({ lines: 0, concepts: 2 + (native(app) ? 0.5 : 0) + (app.has.nearby ? 0.5 : 0) }) },
      { key: "core-plus-adapters", label: "a core package and one per adapter", cost: (app) => ({ lines: 0, concepts: 3.5 + (native(app) ? 1 : 0) + (app.has.nearby ? 1 : 0), trap: 0.02 }) },
    ],
  },
  {
    key: "tables",
    question: "How is a synced table declared, when the app already has a Drizzle table?",
    today: "wrap",
    pick: "direct",
    options: [
      { key: "wrap", label: "syncedColumns + drizzleTable + sqliteReplica (today)", cost: (app) => ({ lines: 3 * app.tables, concepts: 4, trap: app.has.brownfield ? 0.5 : 0.05 }) },
      { key: "direct", label: "the Drizzle table itself, rules beside it", cost: (app) => ({ lines: 0.5 * app.tables, concepts: 1, trap: app.has.brownfield ? 0.05 : 0.01 }) },
      { key: "own-dsl", label: "columns restated in syncmesh's own column helpers", cost: (app) => ({ lines: 9 * app.tables, concepts: 3, trap: 0.3 }) },
    ],
  },
  {
    key: "scope",
    question: "How does a call say which workspace it is about?",
    applies: (app) => app.tenancy !== "personal",
    today: "input-helper",
    pick: "active",
    options: [
      // inOrg / scoped() / inPractice(): one helper per app, restated in each route path
      { key: "input-helper", label: "an id in every input, helper per app (today)", cost: (app) => ({ lines: 5 + app.procedures + 0.15 * app.callSites, concepts: 2, trap: 0.08 }) },
      { key: "path", label: "the procedure names its partition: `.partition(organization)`", cost: (app) => ({ lines: 0.15 * app.callSites, concepts: 1, trap: 0.03 }) },
      { key: "path-and-bind", label: "`.partition(organization)`, and `api.with({ … })` fills it for a screen", cost: (app) => ({ lines: 0.03 * app.callSites + 1, concepts: 2, trap: 0.03 }) },
      // the id comes from sign-in; a call names one only to reach another. The hidden input is the trap
      { key: "active", label: "the active one comes from sign-in; a call names an id only to reach another", cost: (app) => ({ lines: app.has.secondOrg ? 0.02 * app.callSites : 0, concepts: 1, trap: app.has.secondOrg ? 0.07 : 0.04 }) },
      { key: "bound-client", label: "a client is bound to one workspace when it is made", cost: (app) => ({ lines: app.has.secondOrg || app.tenancy === "nested" ? 14 : 1, concepts: 1, trap: app.has.secondOrg ? 0.2 : 0.03 }) },
    ],
  },
  {
    key: "http-face",
    question: "How does a procedure become reachable over plain HTTP?",
    applies: (app) => !peerOnly(app),
    today: "route-required",
    pick: "http-line",
    options: [
      // today every procedure must open with a method and a path, wanted or not
      { key: "route-required", label: "every procedure starts with a route (today)", cost: (app) => ({ lines: 0.5 * app.procedures, concepts: 2, trap: 0.06 }) },
      { key: "http-line", label: "an optional `.http(…)` line on the procedures that want one", cost: (app) => ({ lines: app.has.restConsumers ? 0.5 * app.procedures : 0, concepts: app.has.restConsumers ? 1 : 0, trap: 0.02 }) },
      { key: "server-table", label: "a table of routes in the server file", cost: (app) => ({ lines: app.has.restConsumers ? 0.7 * app.procedures : 0, concepts: app.has.restConsumers ? 1 : 0, trap: app.has.restConsumers ? 0.08 : 0.02 }) },
    ],
  },
  {
    key: "server-store",
    question: "Where does a server with a database keep what devices send it?",
    applies: (app) => !peerOnly(app),
    today: "two",
    pick: "one",
    options: [
      { key: "two", label: "its database, and a SQLite file per room (today)", cost: (app) => ({ lines: 2, concepts: 2, trap: app.database === "sqlite" ? 0.03 : 0.2, blocked: app.database === "edge" && app.host === "next" }) },
      { key: "room-in-db", label: "the room log moved into the database: two copies", cost: () => ({ lines: 0, concepts: 1, trap: 0.05 }) },
      { key: "one", label: "its database, once", cost: () => NOTHING },
    ],
  },
  {
    key: "database",
    question: "How is the database handed to the server?",
    applies: (app) => !peerOnly(app),
    today: "driver-twice",
    pick: "the-db",
    options: [
      { key: "driver-twice", label: "a driver wrapped for storage and again for idempotency (today)", cost: () => ({ lines: 3, concepts: 4, trap: 0.03 }) },
      { key: "the-db", label: "the Drizzle database the app already has", cost: (app) => ({ lines: 1, concepts: 1, trap: app.database === "postgresOther" ? 0.05 : 0.01 }) },
    ],
  },
  {
    key: "mount",
    question: "How do the routes and the sync socket get onto the app's server?",
    applies: (app) => !peerOnly(app),
    today: "one-plugin",
    pick: "handler-and-plugins",
    options: [
      // the trial, before the Elysia plugin: 21 lines of socket wiring and 34 of routes
      { key: "by-hand", label: "the host registers routes and wires the socket", cost: () => ({ lines: 55, concepts: 6, trap: 0.25 }) },
      { key: "one-plugin", label: "a plugin for Elysia, by hand elsewhere (today)", cost: (app) => (app.host === "elysia" ? { lines: 1, concepts: 3, trap: 0.03 } : { lines: 55, concepts: 6, trap: 0.25 }) },
      { key: "handler-and-plugins", label: "one line per framework, over one Request handler", cost: (app) => ({ lines: app.host === "node" ? 3 : 1, concepts: 1, trap: 0.03 }) },
    ],
  },
  {
    key: "auth",
    question: "How does the app's sign-in reach syncmesh?",
    applies: (app) => !peerOnly(app),
    today: "four-handoffs",
    pick: "one-option",
    options: [
      {
        key: "four-handoffs",
        label: "plugin, caller, verifyJoin, attach; better-auth only (today)",
        cost: (app) => {
          if (app.auth === "betterAuth") return { lines: 10, concepts: 6, trap: 0.25 };
          // issues, rounds and the examples ship the issuer's private key to the device
          if (app.auth === "none") return { lines: 40, concepts: 8, trap: 0.6 };
          return { lines: 150, concepts: 12, trap: 0.4 };
        },
      },
      {
        key: "one-option",
        label: "one `auth` option: an adapter, or two callbacks",
        cost: (app) => {
          if (app.auth === "betterAuth") return { lines: 2, concepts: 2, trap: 0.03 };
          if (app.auth === "none") return { lines: 1, concepts: 1, trap: 0.1 };
          return { lines: 12, concepts: 3, trap: 0.06 };
        },
      },
      {
        key: "auth-owns-it",
        label: "syncmesh is only a better-auth plugin",
        cost: (app) => (app.auth === "betterAuth" ? { lines: 1, concepts: 1, trap: 0.03 } : { lines: 0, concepts: 0, blocked: true }),
      },
    ],
  },
  {
    key: "enrol",
    question: "How does a device get its access and its connection?",
    applies: (app) => !peerOnly(app),
    today: "by-hand",
    pick: "url",
    options: [
      // notes: fetchSyncConfig, enrolDevice, $transports.add per room, a BroadcastChannel, three call sites
      { key: "by-hand", label: "fetch config, enrol, dial each room, re-enrol on a signal the app sends (today)", cost: (app) => ({ lines: 28 + (native(app) ? 20 : 0), concepts: 7, trap: 0.3 + (app.has.roleChanges ? 0.25 : 0) }) },
      { key: "url", label: "`url`: the client enrols, connects and renews by itself", cost: (app) => ({ lines: app.auth === "betterAuth" ? 2 : 3, concepts: 1, trap: 0.04 + (app.has.roleChanges ? 0.03 : 0) }) },
    ],
  },
  {
    key: "browser",
    question: "Who writes the worker that holds the browser's copy?",
    applies: web,
    today: "app-files",
    pick: "bundler-plugin",
    options: [
      // notes: mesh-worker.ts, the rest of host.ts, mesh.ts and seven lines of Vite config
      { key: "app-files", label: "the app: worker, host and link files (today)", cost: () => ({ lines: 49, concepts: 8, trap: 0.2 }) },
      { key: "worker-entry", label: "the app writes a two-line worker file and passes it", cost: () => ({ lines: 7, concepts: 2, trap: 0.06 }) },
      { key: "bundler-plugin", label: "a bundler plugin; the two-line file where there is none", cost: (app) => ({ lines: app.host === "next" ? 7 : 1, concepts: app.host === "next" ? 2 : 1, trap: 0.06 }) },
      { key: "no-worker", label: "no worker: each tab opens the database", cost: () => ({ lines: 0, concepts: 0, trap: 0.35 }) },
    ],
  },
  {
    key: "native",
    question: "What does a phone app write before its first read?",
    applies: native,
    today: "by-hand",
    pick: "preset",
    options: [
      // issues-native: store open behind a splash, keychain vault, crypto install, phases
      { key: "by-hand", label: "store, vault, crypto and app phases wired by the app (today)", cost: () => ({ lines: 120, concepts: 12, trap: 0.25 }) },
      { key: "preset", label: "the Expo entry point brings its own store, vault and phases", cost: () => ({ lines: 4, concepts: 2, trap: 0.08 }) },
    ],
  },
  {
    key: "nearby",
    question: "How are Bluetooth and LAN turned on?",
    applies: (app) => app.has.nearby,
    today: "full-config",
    pick: "on",
    options: [
      // issues-native ble.ts and wifi.ts: 65 lines of UUIDs, groups, names and callbacks
      { key: "full-config", label: "UUIDs, groups, names and callbacks per radio (today)", cost: () => ({ lines: 65, concepts: 10, trap: 0.3 }) },
      // the radios have never run on hardware: the same risk under any API
      { key: "defaults", label: "`nearby: [bluetooth(), lan()]`, ids derived from the app", cost: () => ({ lines: 3, concepts: 3, trap: 0.25 }) },
      { key: "on", label: "`nearby: true` and one Expo plugin line: every radio the phone has", cost: () => ({ lines: 2, concepts: 1, trap: 0.25 }) },
    ],
  },
  {
    key: "keys",
    question: "Where does the server's signing key come from, and how does a device learn to believe it?",
    applies: (app) => !peerOnly(app),
    today: "env-and-trust",
    pick: "in-database",
    options: [
      { key: "env-and-trust", label: "an env key parsed by the app, named three times, fetched by the device (today)", cost: () => ({ lines: 9, concepts: 5, trap: 0.1 }) },
      { key: "secret-option", label: "one `secret` the app must set", cost: () => ({ lines: 1, concepts: 1, trap: 0.04 }) },
      { key: "in-database", label: "made at first start and kept in the database; `secret` overrides", cost: () => ({ lines: 0, concepts: 0, trap: 0.03 }) },
    ],
  },
  {
    key: "results",
    question: "What does a call give back?",
    today: "handles",
    pick: "plain",
    options: [
      // four read forms and four write forms across the apps; `.committed` plus a failure state
      { key: "handles", label: "a descriptor, a write handle, `.committed` (today)", cost: (app) => ({ lines: 6 + 0.3 * app.callSites, concepts: 4, trap: 0.15 }) },
      { key: "plain", label: "await a read for rows, await a write for its result", cost: () => ({ lines: 0, concepts: 2, trap: 0.03 }) },
    ],
  },
  {
    key: "acting-for",
    question: "How does the server write for a member, or for itself?",
    applies: (app) => app.has.serverWrites || app.has.restConsumers,
    today: "server-role",
    pick: "event-names-user",
    options: [
      { key: "server-role", label: "a `server` role on every ladder and in every rule (today)", cost: (app) => ({ lines: 3 + 0.5 * app.tables, concepts: 3, trap: 0.3 }) },
      { key: "server-exempt", label: "the server's own events skip the rules; nothing says for whom", cost: () => ({ lines: 0, concepts: 1, trap: 0.15 }) },
      { key: "event-names-user", label: "`server.as(user)`: the event names the member, rules judge the member", cost: () => ({ lines: 0, concepts: 1, trap: 0.03 }) },
    ],
  },
  {
    key: "roles",
    question: "What role does a person in two workspaces act with?",
    applies: (app) => app.has.secondOrg,
    today: "one-role",
    pick: "role-per-partition",
    options: [
      { key: "one-role", label: "the role of the workspace enrolled last (today)", cost: () => ({ lines: 0, concepts: 0, trap: 0.5 }) },
      { key: "role-per-partition", label: "a role per workspace, carried in the grant", cost: () => ({ lines: 0, concepts: 0, trap: 0.03 }) },
    ],
  },
  {
    key: "reactions",
    question: "How does the server act on rows that arrive?",
    applies: (app) => app.has.serverLogic,
    today: "watchdog",
    pick: "watch",
    options: [
      { key: "watchdog", label: "a watchdog function bound to one workspace (today)", cost: (app) => ({ lines: 15, concepts: 3, trap: app.tenancy === "personal" ? 0.05 : 0.35 }) },
      { key: "watch", label: "`server.watch(table, fn)`, every workspace, resumed after a restart", cost: () => ({ lines: 4, concepts: 1, trap: 0.05 }) },
    ],
  },
  {
    key: "tab-reach",
    question: "Can a browser tab use presence and files?",
    applies: (app) => web(app) && (app.has.presence || app.has.files),
    today: "no",
    pick: "yes",
    options: [
      { key: "no", label: "no: the worker link carries neither (today)", cost: () => ({ lines: 0, concepts: 0, blocked: true }) },
      { key: "yes", label: "yes: `client.presence`, `client.files`", cost: () => ({ lines: 0, concepts: 2, trap: 0.05 }) },
    ],
  },
  {
    key: "fleet",
    question: "More than one server process",
    applies: (app) => app.has.multiInstance,
    today: "fanout",
    pick: "owner",
    options: [
      { key: "fanout", label: "rooms fan out over LISTEN/NOTIFY; one node holds the data (today)", cost: () => ({ lines: 15, concepts: 4, trap: 0.3 }) },
      // unbuilt, so it keeps a real trap: a failover nobody has run yet
      { key: "owner", label: "one process owns sync; the others hand their connections to it", cost: () => ({ lines: 1, concepts: 1, trap: 0.12 }) },
      // the engine keeps state in memory today, so two engines on one log is the riskiest answer
      { key: "every-process", label: "every process runs sync on the shared database", cost: () => ({ lines: 0, concepts: 0, trap: 0.35 }) },
    ],
  },
  {
    key: "first-run",
    question: "What stands between a new project and the first synced row?",
    today: "auth-first",
    pick: "dev-auth",
    options: [
      { key: "auth-first", label: "sign-in and grants must work before anything syncs (today)", cost: (app) => ({ lines: 0, concepts: 0, trap: app.auth === "none" ? 0.02 : 0.1 }) },
      { key: "implicit-open", label: "no `auth` means anyone is let in", cost: () => ({ lines: 0, concepts: 0, trap: 0.15 }) },
      { key: "dev-auth", label: "`auth: devAuth()`, refused in production", cost: () => ({ lines: 1, concepts: 1, trap: 0.02 }) },
    ],
  },
  {
    key: "serverless",
    question: "A mesh with no server",
    applies: peerOnly,
    today: "issuer-on-device",
    pick: "either",
    options: [
      { key: "issuer-on-device", label: "the app handles the issuer key and grants (today)", cost: () => ({ lines: 60, concepts: 10, trap: 0.4 }) },
      { key: "owner-device", label: "an owner device that invites, removes and can be backed up", cost: () => ({ lines: 12, concepts: 4, trap: 0.12 }) },
      // everyone with the key is a member with the same access: no removing one person
      { key: "shared-key", label: "a shared key: everyone who has it is in", cost: (app) => ({ lines: 2, concepts: 1, trap: app.has.roleChanges ? 0.4 : 0.1, blocked: app.tenancy === "nested" || app.tenancy === "timed" }) },
      { key: "either", label: "a shared key for a closed group, an owner device where people come and go", cost: (app) => (app.has.roleChanges || app.tenancy === "nested" || app.tenancy === "timed" || app.tenancy === "perRecord" ? { lines: 12, concepts: 4, trap: 0.12 } : { lines: 2, concepts: 2, trap: 0.1 }) },
    ],
  },
];

// ── the run ───────────────────────────────────────────────────────────────────────────────────

const optionCost = (world: World, axis: Axis, option: Option, app: App): Cost => {
  const raw = option.cost(app);
  const name = `${axis.key}/${option.key}`;
  return {
    lines: raw.lines * world.cost(`${name}:lines`),
    concepts: raw.concepts * world.cost(`${name}:concepts`),
    trap: Math.min(0.95, (raw.trap ?? 0) * world.cost(`${name}:trap`)),
    blocked: raw.blocked === true,
  };
};

const score = (world: World, cost: Cost) =>
  cost.lines +
  world.perConcept * cost.concepts +
  world.perTrap * (cost.trap ?? 0) +
  (cost.blocked === true ? world.perBlocked : 0);

interface Tally {
  apps: number;
  lines: number;
  concepts: number;
  trap: number;
  blocked: number;
  wins: number;
}
/** A single choice whose trap is at least this likely counts as a sharp edge. */
const SHARP = 0.15;

const emptyTally = (): Tally => ({ apps: 0, lines: 0, concepts: 0, trap: 0, blocked: 0, wins: 0 });

const byOption = new Map<string, Tally>();
const tally = (axis: Axis, option: Option) => {
  const name = `${axis.key}/${option.key}`;
  const known = byOption.get(name) ?? emptyTally();
  byOption.set(name, known);
  return known;
};

interface Whole {
  readonly lines: number;
  readonly concepts: number;
  /** The chance that none of the app's choices bites. */
  readonly safe: number;
  /** The largest trap any one choice carries for this app. */
  readonly sharpest: number;
  readonly blocked: boolean;
}
const wholes = { today: [] as Whole[], pick: [] as Whole[] };
/** What swapping one axis from today's choice to the pick saves, per world. */
const savings = new Map<string, number[]>();
/** What the pick still costs, split by a feature being present or absent. */
const remaining = new Map<string, { with: number[]; without: number[] }>();
let pickBeatsToday = 0;

const design = (world: World, app: App, which: "today" | "pick") => {
  let lines = 0;
  let concepts = 0;
  let safe = 1;
  let sharpest = 0;
  let blocked = false;
  let total = 0;
  for (const axis of AXES) {
    if (axis.applies !== undefined && !axis.applies(app)) continue;
    const option = axis.options.find((candidate) => candidate.key === axis[which]);
    if (option === undefined) throw new Error(`${axis.key} has no option ${axis[which]}`);
    const cost = optionCost(world, axis, option, app);
    lines += cost.lines;
    concepts += cost.concepts;
    safe *= 1 - (cost.trap ?? 0);
    sharpest = Math.max(sharpest, cost.trap ?? 0);
    blocked ||= cost.blocked === true;
    total += score(world, cost);
  }
  return { whole: { lines, concepts, safe, sharpest, blocked } satisfies Whole, total };
};

for (let w = 0; w < WORLDS; w += 1) {
  const world = drawWorld();
  const worldScore = new Map<string, number>();
  const saved = new Map<string, number>();
  let todayTotal = 0;
  let pickTotal = 0;
  for (let a = 0; a < APPS_PER_WORLD; a += 1) {
    const app = drawApp(world);
    for (const axis of AXES) {
      if (axis.applies !== undefined && !axis.applies(app)) continue;
      const scored = new Map<string, number>();
      for (const option of axis.options) {
        const cost = optionCost(world, axis, option, app);
        const into = tally(axis, option);
        into.apps += 1;
        into.lines += cost.lines;
        into.concepts += cost.concepts;
        into.trap += cost.trap ?? 0;
        into.blocked += cost.blocked === true ? 1 : 0;
        const points = score(world, cost);
        scored.set(option.key, points);
        const name = `${axis.key}/${option.key}`;
        worldScore.set(name, (worldScore.get(name) ?? 0) + points);
      }
      saved.set(axis.key, (saved.get(axis.key) ?? 0) + (scored.get(axis.today) ?? 0) - (scored.get(axis.pick) ?? 0));
    }
    const today = design(world, app, "today");
    const picked = design(world, app, "pick");
    wholes.today.push(today.whole);
    wholes.pick.push(picked.whole);
    todayTotal += today.total;
    pickTotal += picked.total;
    for (const flag of Object.keys(FLAGS) as Flag[]) {
      const split = remaining.get(flag) ?? { with: [], without: [] };
      remaining.set(flag, split);
      (app.has[flag] ? split.with : split.without).push(picked.total);
    }
    for (const dimension of ["host", "database", "auth", "tenancy", "client"] as const) {
      const name = `${dimension}=${app[dimension]}`;
      const split = remaining.get(name) ?? { with: [], without: [] };
      remaining.set(name, split);
      split.with.push(picked.total);
    }
  }
  if (pickTotal < todayTotal) pickBeatsToday += 1;
  for (const axis of AXES) {
    let best: string | undefined;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const option of axis.options) {
      const points = worldScore.get(`${axis.key}/${option.key}`);
      if (points !== undefined && points < bestScore) {
        bestScore = points;
        best = option.key;
      }
    }
    const winner = axis.options.find((option) => option.key === best);
    if (winner !== undefined) tally(axis, winner).wins += 1;
    const list = savings.get(axis.key) ?? [];
    savings.set(axis.key, list);
    list.push((saved.get(axis.key) ?? 0) / APPS_PER_WORLD);
  }
}

// ── the report ────────────────────────────────────────────────────────────────────────────────

const sorted = (values: readonly number[]) => values.toSorted((a, b) => a - b);
const at = (values: readonly number[], q: number) => sorted(values)[Math.floor(q * (values.length - 1))] ?? 0;
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
const fixed = (value: number, digits = 0) => value.toFixed(digits);
const percent = (value: number) => `${fixed(value * 100)}%`;
const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;

/** `apps/notes`: Elysia, Postgres through Drizzle, better-auth, one workspace kind, a browser. */
const NOTES = {
  host: "elysia",
  database: "postgresDrizzle",
  auth: "betterAuth",
  tenancy: "workspace",
  client: "web",
  has: { serverLogic: false, serverWrites: false, restConsumers: true, presence: false, files: false, documents: false, nearby: false, roleChanges: true, multiInstance: false, brownfield: false, manyScreens: false, secondOrg: false },
  tables: 1,
  procedures: 3,
  callSites: 3,
} satisfies App;
/** Counted from the app by the usage audit: 37 server lines, 80 client lines, 6 shared; 32 names plus about 20 option keys. */
const CALIBRATION = { lines: 123, concepts: 52 };
// the model lands within a few lines and names of that count; see the first table

const flat = { ...drawWorld(), cost: () => 1 } satisfies World;
const notes = { today: design(flat, NOTES, "today").whole, pick: design(flat, NOTES, "pick").whole };

console.log(`seed ${SEED}, ${WORLDS} worlds of ${APPS_PER_WORLD} apps (${WORLDS * APPS_PER_WORLD} apps)\n`);

console.log("## Calibration: the model's cost for apps/notes against the count from its source\n");
console.log(row(["", "setup lines", "names to learn"]));
console.log(row(["---", "---", "---"]));
console.log(row(["counted in apps/notes", String(CALIBRATION.lines), `about ${CALIBRATION.concepts}`]));
console.log(row(["model, today's API", fixed(notes.today.lines), fixed(notes.today.concepts)]));
console.log(row(["model, proposed API", fixed(notes.pick.lines), fixed(notes.pick.concepts)]));

console.log("\n## The whole design, over every sampled app\n");
console.log(row(["", "setup lines p10 / median / p90", "names p10 / median / p90", "chance of at least one trap", "apps with a sharp edge", "apps needing something the API cannot reach", "plug and play"]));
console.log(row(["---", "---", "---", "---", "---", "---", "---"]));
for (const which of ["today", "pick"] as const) {
  const all = wholes[which];
  const lines = all.map((whole) => whole.lines);
  const concepts = all.map((whole) => whole.concepts);
  const trapped = mean(all.map((whole) => 1 - whole.safe));
  const blocked = mean(all.map((whole) => (whole.blocked ? 1 : 0)));
  // a sharp edge: one choice that alone fails silently about one time in seven, or more
  const sharp = mean(all.map((whole) => (whole.sharpest >= SHARP ? 1 : 0)));
  // plug and play: at most 40 lines of setup, no sharp edge, and buildable
  const easy = mean(all.map((whole) => (whole.lines <= 40 && whole.sharpest < SHARP && !whole.blocked ? 1 : 0)));
  console.log(
    row([
      which === "today" ? "today's API" : "proposed API",
      `${fixed(at(lines, 0.1))} / ${fixed(at(lines, 0.5))} / ${fixed(at(lines, 0.9))}`,
      `${fixed(at(concepts, 0.1))} / ${fixed(at(concepts, 0.5))} / ${fixed(at(concepts, 0.9))}`,
      percent(trapped),
      percent(sharp),
      percent(blocked),
      percent(easy),
    ]),
  );
}
console.log(`\nThe proposed design scores better than today's in ${percent(pickBeatsToday / WORLDS)} of worlds.`);

console.log("\n## Each choice: mean cost over the apps it applies to, and how often it wins\n");
for (const axis of AXES) {
  console.log(`### ${axis.question}\n`);
  console.log(row(["option", "lines", "names", "trap", "blocked", `best in (of ${WORLDS} worlds)`]));
  console.log(row(["---", "---", "---", "---", "---", "---"]));
  for (const option of axis.options) {
    const t = tally(axis, option);
    const marks = option.key === axis.pick ? " ← pick" : "";
    console.log(
      row([
        `${option.label}${marks}`,
        fixed(t.lines / t.apps, 1),
        fixed(t.concepts / t.apps, 1),
        percent(t.trap / t.apps),
        percent(t.blocked / t.apps),
        percent(t.wins / WORLDS),
      ]),
    );
  }
  console.log("");
}

console.log("## Which single change buys the most (score saved per app, averaged over all apps)\n");
console.log(row(["change", "p10", "median", "p90", "worlds where it helps"]));
console.log(row(["---", "---", "---", "---", "---"]));
const ranked = [...savings.entries()].toSorted((a, b) => at(b[1], 0.5) - at(a[1], 0.5));
for (const [key, list] of ranked) {
  const axis = AXES.find((candidate) => candidate.key === key);
  console.log(row([axis?.question ?? key, fixed(at(list, 0.1)), fixed(at(list, 0.5)), fixed(at(list, 0.9)), percent(mean(list.map((value) => (value > 0 ? 1 : 0))))]));
}

console.log("\n## Where the proposed design is still expensive (mean score of apps with the feature, against all apps)\n");
const baseline = mean((remaining.get("serverLogic")?.with ?? []).concat(remaining.get("serverLogic")?.without ?? []));
console.log(row(["apps with", "mean score", "against all apps"]));
console.log(row(["---", "---", "---"]));
const weak = [...remaining.entries()]
  .map(([name, split]) => [name, mean(split.with)] as const)
  .toSorted((a, b) => b[1] - a[1])
  .slice(0, 10);
for (const [name, value] of weak) console.log(row([name, fixed(value), `${fixed(value / baseline, 2)}x`]));
console.log(row(["all apps", fixed(baseline), "1.00x"]));
