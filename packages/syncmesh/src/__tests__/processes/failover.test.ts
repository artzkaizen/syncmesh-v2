import { describe, expect, test } from "bun:test";

import type { OwnCall, Served, World } from "./world.js";

import { PG, WATCHER, createWorld, until } from "./world.js";

/**
 * The drill of step 7 (plan/api-redesign.md, section 13): real processes over one real Postgres,
 * devices writing over WebSockets through every one of them, and the owner taken away while they
 * write. Whatever the way it goes, no write that read `accepted` is missing, none is there
 * twice, the devices resume, and nothing that owned the database before can write to it again.
 *
 * `SYNCMESH_DRILL_RUNS` is how many times each is run, at a different moment each time.
 */
const RUNS = Number(Bun.env.SYNCMESH_DRILL_RUNS ?? 2);
const DEVICES = 6;
const WRITES = 80;
const ABOUT = { organizationId: "acme" };
type Device = Awaited<ReturnType<World["device"]>>;

/** Six people, each on a device that dials the live processes in turn, as a load balancer sends it. */
const crowd = async (world: World): Promise<Device[]> => {
  for (let n = 0; n < DEVICES; n += 1) await world.member(`user${String(n)}`);
  return Promise.all(
    Array.from({ length: DEVICES }, (_, n) => {
      let turn = n;
      return world.device(`user${String(n)}`, () => {
        const live = world.processes.filter((each) => each.alive());
        turn += 1;
        return live[turn % live.length]?.port ?? 1;
      });
    }),
  );
};

/**
 * What the app's own code wrote through `server.as`, in whichever process was asked. The server
 * signs these itself and numbers them itself, so two runs that numbered alike would show here.
 */
interface OwnWrites {
  readonly taken: Set<string>;
  /** Asked for and not answered with a yes: each is there once, or not at all. */
  readonly unsure: Set<string>;
}

const ownWrites = async (world: World, going: () => boolean, own: OwnWrites): Promise<void> => {
  // on until one is accepted: a cut that lands early can leave every call before it unanswered
  for (let at = 0; going() || own.taken.size === 0; at += 1) {
    const live = world.processes.filter((each) => each.alive());
    const served = live[at % live.length];
    const id = `own-${String(at)}`;
    const call = {
      as: `user${String(at % DEVICES)}`,
      call: "add",
      input: { ...ABOUT, id, body: id },
    } satisfies OwnCall;
    const answered = await served?.own("call", call).catch(() => undefined);
    (answered?.accepted === true ? own.taken : own.unsure).add(id);
    await Bun.sleep(15);
  }
};

/** Has every device write at its own pace, and the app's own code beside them. */
const writing = (world: World, devices: readonly Device[], writes = WRITES) => {
  const own = { taken: new Set<string>(), unsure: new Set<string>() } satisfies OwnWrites;
  let going = true;
  const owned = ownWrites(world, () => going, own);
  const device = Promise.all(
    devices.map(async (device, n) => {
      for (let at = 0; at < writes; at += 1) {
        const id = `d${String(n)}-${String(at)}`;
        (await device.api.notes.add({ ...ABOUT, id, body: `note ${id}` })).unwrap();
        await Bun.sleep(5 + (n % 3) * 3);
      }
    }),
  );
  const done = (async () => {
    await device;
    going = false;
    await owned;
  })();
  return { done, written: { total: devices.length * writes, own } };
};

const acceptedAll = async (devices: readonly Device[]): Promise<string[]> =>
  (
    await Promise.all(
      devices.map(async (device) =>
        (await device.accepted()).map((seq) => `${device.peer}:${String(seq)}`),
      ),
    )
  ).flat();

/** Every write is there once, every device agrees, and no two events share a number. */
const holds = async (
  world: World,
  devices: readonly Device[],
  written: { readonly total: number; readonly own: OwnWrites },
) => {
  const { total, own } = written;
  const settled = await until(async () => (await acceptedAll(devices)).length >= total, 60_000);
  const accepted = await acceptedAll(devices);
  expect({ settled, accepted: accepted.length }).toEqual({ settled: true, accepted: total });
  const events = await world.events();
  const kept = new Set(events);
  expect(accepted.filter((id) => !kept.has(id))).toEqual([]);
  // the log is keyed by author and number, so a second under one number would be a lost event:
  // the arrival order has no two alike either
  expect(kept.size).toBe(events.length);
  const [counts] = await world.sql`
    SELECT count(*)::int AS events, count(DISTINCT arrival)::int AS arrivals FROM syncmesh.events WHERE local = 0`;
  expect(counts?.events).toBe(counts?.arrivals);
  const rows: { id: string }[] = await world.sql`SELECT id FROM notes`;
  const there = new Set(rows.map((row) => row.id));
  // what the app was told was accepted is there, and whatever is there was asked for, once
  expect([...own.taken].filter((id) => !there.has(id))).toEqual([]);
  const late = [...own.unsure].filter((id) => there.has(id));
  expect(rows.length).toBe(total + own.taken.size + late.length);
  expect(own.taken.size).toBeGreaterThan(0);
  // the server's own numbers run without a gap or a repeat, whoever gave them out
  const numbered: { peer: string; first: string; last: string; count: string }[] = await world.sql`
    SELECT peer, min(seq) AS first, max(seq) AS last, count(*) AS count
    FROM syncmesh.events WHERE local = 0 GROUP BY peer`;
  for (const { peer, first, last, count } of numbered)
    expect([peer, Number(last) - Number(first) + 1]).toEqual([peer, Number(count)]);
  // a write that was refused in a process that lost its place did not take the process with it
  expect(world.processes.filter((each) => !each.alive() && !each.running.killed)).toEqual([]);
  // each device ends with every other's writes
  const heard = async () =>
    (
      await Promise.all(
        devices.map(async (device) => (await device.api.notes.list(ABOUT)).unwrap().data.length),
      )
    ).every((count) => count === rows.length);
  expect(await until(heard, 30_000)).toBe(true);
  expect(await world.audited()).toEqual({ refused: 0, unwatched: "members" });
};

/**
 * The longest time nobody read `accepted`, from `at` on, in milliseconds. That there was an
 * `accepted` after it says the owner went while devices were still writing.
 */
const watchGap = (devices: readonly Device[]) => {
  const seen: number[] = [];
  let last = 0;
  let watching = true;
  const loop = (async () => {
    while (watching) {
      const count = (await acceptedAll(devices)).length;
      if (count > last) seen.push(performance.now());
      last = count;
      await Bun.sleep(10);
    }
  })();
  return async (at: number): Promise<number> => {
    watching = false;
    await loop;
    const after = seen.filter((moment) => moment > at);
    expect(after.length).toBeGreaterThan(0);
    const from = [seen.findLast((moment) => moment <= at) ?? at, ...after];
    return Math.round(Math.max(...after.map((moment, n) => moment - (from[n] ?? moment))));
  };
};

const some = (devices: readonly Device[], count: number) =>
  until(async () => (await acceptedAll(devices)).length >= count);

const middle = (values: readonly number[]): number =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/** What one run of a drill took: until another process ran sync, and the longest pause its devices saw. */
interface Took {
  readonly handOver: number;
  readonly pause: number;
}

const report = (drill: string, took: readonly Took[]): void => {
  const [handOver, pause] = [took.map((each) => each.handOver), took.map((each) => each.pause)];
  const said = (values: readonly number[]): string =>
    `median ${String(middle(values))} ms, longest ${String(Math.max(...values))} ms`;
  process.stderr.write(
    `DRILL ${drill}: ${String(took.length)} runs; next owner after ${said(handOver)}; longest pause in accepted writes ${said(pause)}\n`,
  );
};

const owning = async (world: World): Promise<Served> => {
  expect(await until(() => world.owner() !== undefined, 40_000)).toBe(true);
  return world.owner() ?? expect.unreachable();
};

/** Runs one drill `RUNS` times, each on a database of its own with `processes` processes. */
const drill = async (
  name: string,
  processes: number,
  body: (world: World, devices: readonly Device[], run: number) => Promise<Took>,
) => {
  const took: Took[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const world = await createWorld();
    try {
      for (let n = 0; n < processes; n += 1) await world.start();
      took.push(await body(world, processes === 0 ? [] : await crowd(world), run));
    } finally {
      await world.close();
    }
  }
  report(name, took);
};
const LIMIT = 60_000 + RUNS * 60_000;

describe.if(PG !== "")("the owner goes while devices write through every process", () => {
  test(
    "killed mid-write: another takes over, and nothing is lost or doubled",
    () =>
      drill("kill -9 the owner", 2, async (world, devices, run) => {
        const { done, written } = writing(world, devices);
        const gap = watchGap(devices);
        // a different number of writes in, and a different moment within one, every run
        await some(devices, 10 + ((run * 17) % 120));
        await Bun.sleep((run * 7) % 23);
        const first = await owning(world);
        const at = performance.now();
        first.running.kill("SIGKILL");
        await first.running.exited;
        const next = await owning(world);
        const handOver = Math.round(performance.now() - at);
        expect(next).not.toBe(first);
        await done;
        await holds(world, devices, written);
        return { handOver, pause: await gap(at) };
      }),
    LIMIT,
  );

  test(
    "killed twice in a row: the third process carries on",
    () =>
      drill("kill -9 two owners in a row", 3, async (world, devices, run) => {
        const { done, written } = writing(world, devices);
        const gap = watchGap(devices);
        await some(devices, 20 + ((run * 13) % 60));
        const first = await owning(world);
        const at = performance.now();
        first.running.kill("SIGKILL");
        await until(() => world.owner() !== undefined && world.owner() !== first);
        const second = await owning(world);
        const handOver = Math.round(performance.now() - at);
        await Bun.sleep((run * 11) % 90);
        second.running.kill("SIGKILL");
        await second.running.exited;
        await owning(world);
        await done;
        await holds(world, devices, written);
        return { handOver, pause: await gap(at) };
      }),
    LIMIT,
  );

  test(
    "stopped cleanly under load: the hand-over waits for no timeout",
    () =>
      drill("clean stop under load", 2, async (world, devices, run) => {
        const { done, written } = writing(world, devices);
        const gap = watchGap(devices);
        await some(devices, 10 + ((run * 19) % 100));
        const first = await owning(world);
        const at = performance.now();
        first.running.kill("SIGTERM");
        await until(() => world.owner() !== undefined && world.owner() !== first);
        // what it had was let go of, and not timed out of
        const handOver = Math.round(performance.now() - at);
        expect(handOver).toBeLessThan(5_000);
        expect(await first.running.exited).toBe(0);
        await done;
        await holds(world, devices, written);
        return { handOver, pause: await gap(at) };
      }),
    LIMIT,
  );

  test(
    "its database connections cut while it lives: it stops, and one of them starts afresh",
    () =>
      drill("database connections cut", 2, async (world, devices, run) => {
        const { done, written } = writing(world, devices);
        const gap = watchGap(devices);
        await some(devices, 10 + ((run * 23) % 100));
        const [cut] = await world.sql`SELECT run FROM syncmesh.owner`;
        const at = performance.now();
        // every connection of every process, the ones holding a write open among them
        await world.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND application_name <> ${WATCHER}`;
        const again = async () => {
          const [now] = await world.sql`SELECT run FROM syncmesh.owner`;
          return now?.run !== cut?.run && world.owner() !== undefined;
        };
        expect(await until(again, 30_000)).toBe(true);
        const handOver = Math.round(performance.now() - at);
        await done;
        await holds(world, devices, written);
        return { handOver, pause: await gap(at) };
      }),
    LIMIT,
  );

  test(
    "both started at the same instant: one owns, and both serve",
    () =>
      drill("two started at once", 0, async (world) => {
        const [one, two] = await Promise.all([world.start(), world.start()]);
        expect([one.owns(), two.owns()].filter(Boolean)).toHaveLength(1);
        const devices = await crowd(world);
        const { done, written } = writing(world, devices, 10);
        await done;
        await holds(world, devices, written);
        return { handOver: 0, pause: 0 };
      }),
    LIMIT,
  );
});

describe.if(PG !== "")("an owner that is paused", () => {
  test(
    "past the hand-over, then resumed: it writes nothing, and passes its requests on",
    () =>
      drill("SIGSTOP the owner, SIGCONT after the hand-over", 2, async (world, devices, run) => {
        const { done, written } = writing(world, devices);
        const gap = watchGap(devices);
        await some(devices, 10 + ((run * 29) % 100));
        // the app's own code has been answered too: one asked first may still be behind the devices
        expect(await until(() => written.own.taken.size > 0, 10_000)).toBe(true);
        const first = await owning(world);
        const at = performance.now();
        first.running.kill("SIGSTOP");
        const other = world.processes.find((each) => each !== first) ?? expect.unreachable();
        // Postgres hears nothing from it and lets its lock go
        expect(await until(other.owns, 30_000)).toBe(true);
        const handOver = Math.round(performance.now() - at);
        const [before] = await world.sql`SELECT run FROM syncmesh.owner`;
        first.running.kill("SIGCONT");
        expect(await until(() => !first.owns(), 10_000)).toBe(true);
        // asked at once, it answers from the new owner
        const about = { organizationId: "acme", id: "free" };
        const ran = await first.own("call", { as: "user1", call: "ranBy", input: about });
        expect(ran.pid).toBe(other.running.pid);
        await done;
        await holds(world, devices, written);
        const [after] = await world.sql`SELECT run FROM syncmesh.owner`;
        expect(after?.run).toBe(before?.run);
        // everything it still had under way was refused, and it is still there to pass requests on
        expect(first.alive()).toBe(true);
        return { handOver, pause: await gap(at) };
      }),
    LIMIT,
  );
});
