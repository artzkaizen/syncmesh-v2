import type { Engine } from "@syncmesh/engine";

import { meshDrizzle } from "@syncmesh/drizzle";
import {
  createEngine,
  createMemoryEventStore,
  createValidator,
  openEngine,
} from "@syncmesh/engine";
import { createHlcClock, parsePartitionKey } from "@syncmesh/kernel";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openStores } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq, gt } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createComputed, createSignal, mapArray } from "solid-js";

import type { LiveCall } from "../query.js";

import { createPresence } from "../primitives.js";
import { createQuery } from "../query.js";
import { mount } from "./mount.js";

const jobs = sqliteTable("jobs", {
  id: text().primaryKey(),
  title: text().notNull(),
  rank: integer().notNull(),
});
const org = partition("org", { roles: ranked("member") });
const schema = syncSchema({
  tables: {
    jobs: {
      columns: { id: t.text().primaryKey(), title: t.text(), rank: t.integer() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member") }),
    },
  },
});
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ACME = parsePartitionKey("org:acme").unwrap();
const device = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();

const open = async () => {
  const driver = bunSqliteDriver(":memory:");
  const stores = (await openStores(driver, { tables: [schema.tables.jobs] })).unwrap();
  const validate = createValidator({ schema, getGrant: null });
  const engine = (
    await openEngine({
      peerId: device.peerId,
      clock: createHlcClock({ now: () => T0 }),
      store: stores.events,
      stateStore: stores.state,
      validate,
      atomic: (fn) => stores.atomic(fn),
    })
  ).unwrap();
  const handle = meshDrizzle({ engine, validate, driver, schema, partition: ACME });
  return { engine, handle };
};
type Handle = Awaited<ReturnType<typeof open>>["handle"];

const allJobs = (handle: Handle, key = "jobs-all"): LiveCall<{ id: string; title: string }> => ({
  "~mesh": {
    key,
    live: () =>
      handle.live(handle.db.select({ id: jobs.id, title: jobs.title }).from(jobs).orderBy(jobs.id)),
    settled: () => Promise.resolve(),
  },
});

describe("createQuery", () => {
  test("rows arrive, one update per change, none for an untouched result, and a changed filter re-subscribes", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    const [floor, setFloor] = createSignal(0);
    const runs: string[] = [];
    const { settle } = await mount(() => {
      const result = createQuery(() => ({
        "~mesh": {
          key: `jobs>${floor()}`,
          live: () =>
            handle.live(
              handle.db
                .select({ id: jobs.id })
                .from(jobs)
                .where(gt(jobs.rank, floor()))
                .orderBy(jobs.id),
            ),
          settled: () => Promise.resolve(),
        },
      }));
      createComputed(() =>
        runs.push(`${result.isPending ? "…" : result.data.map((r) => r.id).join(",")}@${floor()}`),
      );
    });
    expect(runs.at(-1)).toBe("j1@0");

    await handle.db.insert(jobs).values({ id: "j2", title: "two", rank: 3 });
    await settle();
    expect(runs.at(-1)).toBe("j1,j2@0");
    const before = runs.length;

    // an insert that leaves this result unchanged updates nothing
    await handle.db.insert(jobs).values({ id: "j0", title: "zero", rank: 0 });
    await settle();
    expect(runs.length).toBe(before);

    // a changed filter is a changed key: fresh subscription, fresh rows
    setFloor(2);
    await settle();
    expect(runs.at(-1)).toBe("j2@2");
  });

  /**
   * The reason this package uses a store and not a signal of arrays: a delivery that changed one
   * row's title must re-run what reads *that* row's title, and nothing that reads any other row.
   * `<For>` keeps each row's DOM because the store keeps each row's node across a reconcile.
   */
  test("one changed row updates that row and no other, and For keeps every row's node", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values([
      { id: "j1", title: "one", rank: 1 },
      { id: "j2", title: "two", rank: 2 },
      { id: "j3", title: "three", rank: 3 },
    ]);
    const reads = new Map<string, number>();
    const nodes: { readonly id: string }[] = [];
    const { value: result, settle } = await mount(() => {
      const result = createQuery(() => allJobs(handle));
      // what <For each={result.data}> does: one mapped item per row node, re-mapped only on change
      const items = mapArray(
        () => result.data,
        (row) => {
          const item = { id: row.id };
          nodes.push(item);
          createComputed(() => {
            void row.title;
            reads.set(row.id, (reads.get(row.id) ?? 0) + 1);
          });
          return item;
        },
      );
      return { result, items };
    });
    const { items } = result;
    expect(items().map((i) => i.id)).toEqual(["j1", "j2", "j3"]);
    // a copy: For hands back one array and updates it in place
    const first = [...items()];

    await handle.db.update(jobs).set({ title: "TWO" }).where(eq(jobs.id, "j2"));
    await settle();
    expect(result.result.data[1]?.title).toBe("TWO");
    expect(reads.get("j2")).toBe(2);
    expect(reads.get("j1")).toBe(1);
    expect(reads.get("j3")).toBe(1);
    // no row was re-created: the mapped items are the very objects the first mapping made
    expect(items().every((item, i) => item === first[i])).toBe(true);
    expect(nodes.length).toBe(3);

    // an insert above keeps the others' nodes too
    await handle.db.insert(jobs).values({ id: "j0", title: "zero", rank: 0 });
    await settle();
    expect(items().map((i) => i.id)).toEqual(["j0", "j1", "j2", "j3"]);
    expect(
      items()
        .slice(1)
        .every((item, i) => item === first[i]),
    ).toBe(true);
    expect(nodes.length).toBe(4);
  });

  test("disposing the owner releases the query", async () => {
    const { handle } = await open();
    let released = 0;
    const { dispose } = await mount(() =>
      createQuery(() => ({
        "~mesh": {
          key: "jobs-released",
          live: () => {
            const inner = handle.live(handle.db.select({ id: jobs.id }).from(jobs));
            return { ...inner, release: () => ((released += 1), inner.release()) };
          },
          settled: () => Promise.resolve(),
        },
      })),
    );
    expect(released).toBe(0);
    dispose();
    expect(released).toBe(1);
  });
});

describe("the done-when", () => {
  test("200 live queries, a 5,000-event catch-up, one update each", async () => {
    const { engine, handle } = await open();
    const counts = Array.from({ length: 200 }, () => 0);
    await mount(() => {
      for (let index = 0; index < 200; index += 1) {
        const result = createQuery(() => ({
          "~mesh": {
            key: `jobs>${index}`,
            live: () =>
              handle.live(
                handle.db
                  .select({ id: jobs.id })
                  .from(jobs)
                  .where(gt(jobs.rank, index))
                  .orderBy(jobs.id),
              ),
            settled: () => Promise.resolve(),
          },
        }));
        createComputed(() => {
          void result.data.length;
          counts[index] = (counts[index] ?? 0) + 1;
        });
      }
    });
    const afterMount = [...counts];

    const author = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 140 + i)).unwrap();
    let ms = 100;
    const remote: Engine = createEngine({
      peerId: author.peerId,
      clock: createHlcClock({ now: () => Temporal.Instant.fromEpochMilliseconds(ms++) }),
      store: createMemoryEventStore(),
      validate: createValidator({ schema, getGrant: null }),
    });
    /* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures; names are brands over these strings */
    for (let i = 0; i < 5000; i += 1) {
      (
        await remote.mutate(
          "jobs.insert" as never,
          (tx) =>
            tx.insert(
              "jobs" as never,
              `r${i}` as never,
              new Map([
                ["id" as never, `r${i}`],
                ["title" as never, `t${i}`],
                ["rank" as never, (i % 400) as never],
              ]) as never,
            ),
          { partition: ACME },
        )
      ).unwrap();
    }
    /* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
    const entries = (await remote.eventsSince(new Map())).unwrap();
    (await engine.receiveBatch(entries)).unwrap();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const extra = counts.map((n, i) => n - (afterMount[i] ?? 0));
    expect(Math.max(...extra)).toBe(1); // one fold batch, one update
    expect(Math.min(...extra)).toBe(1); // and every query's rows really changed
  }, 30_000);
});

describe("createPresence", () => {
  test("follows who is here, once per change, and not when the set is unchanged", async () => {
    const listeners = new Set<() => void>();
    let people: readonly { readonly peerId: string; readonly value: { readonly x: number } }[] = [];
    const topic = {
      peers: () => people,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const runs: string[] = [];
    const { dispose } = await mount(() => {
      const here = createPresence(() => topic);
      createComputed(() =>
        runs.push(
          here()
            .map((p) => `${p.peerId}@${p.value.x}`)
            .join(","),
        ),
      );
    });
    expect(runs.at(-1)).toBe("");

    const alice = { peerId: "a", value: { x: 1 } };
    people = [alice];
    notify();
    expect(runs.at(-1)).toBe("a@1");

    const before = runs.length;
    people = [alice];
    notify();
    expect(runs.length).toBe(before);

    people = [];
    notify();
    expect(runs.at(-1)).toBe("");

    dispose();
    expect(listeners.size).toBe(0);
  });
});

describe("createQuery — a read that failed", () => {
  test("a read that threw never answers, so no empty state can be drawn over it", async () => {
    const { handle } = await open();
    const ghost = sqliteTable("ghost", { id: text().primaryKey() });
    const { value: result, settle } = await mount(() =>
      createQuery(() => ({
        "~mesh": {
          key: "ghost",
          live: () => handle.live(handle.db.select({ id: ghost.id }).from(ghost)),
          settled: () => Promise.resolve(),
        },
      })),
    );
    await settle();
    expect([result.isPending, result.answered, result.data.length]).toEqual([false, "none", 0]);
    expect(result.error).toBeInstanceOf(Error);
  });
});
