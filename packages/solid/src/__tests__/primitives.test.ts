import type { ReadCoverage } from "@syncmesh/client";
import type { Engine } from "@syncmesh/engine";

import { meshDrizzle } from "@syncmesh/drizzle";
import {
  createEngine,
  createMemoryEventStore,
  createValidator,
  openEngine,
} from "@syncmesh/engine";
import { createHlcClock, parsePartitionKey } from "@syncmesh/kernel";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openStores } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq, gt } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createComputed, createSignal, mapArray } from "solid-js";

import type { LiveCall } from "../live-query.js";
import type { OperationRecord } from "../operation.js";
import type { QueryResult } from "../query.js";

import { createCan } from "../can.js";
import { createLiveQuery } from "../live-query.js";
import { createOperation } from "../operation.js";
import { createPresence } from "../presence.js";
import { createQuery } from "../query.js";
import { mount } from "./mount.js";

const jobs = sqliteTable("jobs", {
  id: text().primaryKey(),
  title: text().notNull(),
  rank: integer().notNull(),
});
const org = partition("org", { roles: ladder("member") });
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
  const validate = createValidator({ schema, grantFor: null });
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

describe("createLiveQuery", () => {
  test("rows arrive, one update per change, none for an untouched result, and a changed filter re-subscribes", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    const [floor, setFloor] = createSignal(0);
    const runs: string[] = [];
    const { settle } = await mount(() => {
      const result = createLiveQuery(() => ({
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
      const result = createLiveQuery(() => allJobs(handle));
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

  test("state is the rows keyed, diff names the delivery", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    const { value: last, settle } = await mount(() => createLiveQuery(() => allJobs(handle)));
    expect([...last.state.keys()]).toEqual(["j1"]);
    expect([...last.diff.added.keys()]).toEqual(["j1"]);
    const held = last.state;

    await handle.db.insert(jobs).values({ id: "j2", title: "two", rank: 3 });
    await settle();
    expect([...last.diff.added.keys()]).toEqual(["j2"]);
    expect(last.diff.changed.size).toBe(0);
    // the row the fold did not name is the object it already was, under the same key
    expect(last.state.get("j1")).toBe(held.get("j1"));
  });

  test("disposing the owner releases the query", async () => {
    const { handle } = await open();
    let released = 0;
    const { dispose } = await mount(() =>
      createLiveQuery(() => ({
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

describe("createCan", () => {
  test("flips the moment a grant registers", async () => {
    const listeners = new Set<() => void>();
    let allowed = false;
    const rehearsal = {
      key: "jobs.create:{orgId:acme}",
      run: () => Promise.resolve({ isOk: () => allowed }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const { value: can, settle } = await mount(() => createCan(() => rehearsal));
    expect(can()).toBe(false);
    allowed = true;
    for (const listener of listeners) listener();
    await settle();
    expect(can()).toBe(true);
  });

  /** A rehearsal holds its handle until it rolls back: one per rebuild queues every write behind it. */
  test("rehearses once per key, however many times the descriptor is rebuilt", async () => {
    let runs = 0;
    const descriptor = () => ({
      key: "jobs.delete:{id:1}",
      run: () => {
        runs += 1;
        return Promise.resolve({ isOk: () => true });
      },
      subscribe: () => () => undefined,
    });
    const [tick, setTick] = createSignal(0);
    const { settle } = await mount(() =>
      createCan(() => {
        tick();
        return descriptor();
      }),
    );
    expect(runs).toBe(1);
    for (let i = 1; i <= 5; i += 1) setTick(i);
    await settle();
    expect(runs).toBe(1);
  });
});

describe("createOperation", () => {
  test("one subscription per id however often the ref is rebuilt, and an unchanged record is not an update", async () => {
    const listeners = new Set<() => void>();
    let row: OperationRecord | undefined;
    const ref = () => ({
      id: "op-1",
      status: () => row,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    });
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const [tick, setTick] = createSignal(0);
    const seen: (OperationRecord | undefined)[] = [];
    await mount(() => {
      const op = createOperation(() => {
        tick();
        return ref();
      });
      createComputed(() => seen.push(op()));
    });
    expect(seen.at(-1)).toBeUndefined();
    for (let i = 1; i <= 5; i += 1) setTick(i);
    expect(listeners.size).toBe(1);

    row = { id: "op-1", label: "page.update", status: "applied" };
    notify();
    expect(seen.at(-1)?.status).toBe("applied");

    const before = seen.length;
    notify(); // the same record object: nothing moves
    expect(seen.length).toBe(before);

    row = { id: "op-1", label: "page.update", status: "superseded" };
    notify();
    expect(seen.at(-1)?.status).toBe("superseded");
  });

  test("no ref reads nothing and subscribes to nothing", async () => {
    const { value: op } = await mount(() => createOperation(() => undefined));
    expect(op()).toBeUndefined();
  });
});

describe("the done-when", () => {
  test("200 live queries, a 5,000-event catch-up, one update each", async () => {
    const { engine, handle } = await open();
    const counts = Array.from({ length: 200 }, () => 0);
    await mount(() => {
      for (let index = 0; index < 200; index += 1) {
        const result = createLiveQuery(() => ({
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
      validate: createValidator({ schema, grantFor: null }),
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

describe("createLiveQuery — coverage names a source (ch. 9)", () => {
  test("local-only, then partial naming the near source, then caught-up naming the far one", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    const checkpoint = { at: T0, cursors: new Map() };
    let reading: ReadCoverage = { kind: "local-only" };
    const listeners = new Set<() => void>();
    const move = (next: ReadCoverage) => {
      reading = next;
      for (const listener of listeners) listener();
    };
    const seen: string[] = [];
    const { settle } = await mount(() => {
      const result = createLiveQuery(() => ({
        "~mesh": {
          ...allJobs(handle)["~mesh"],
          coverage: () => reading,
          onCoverage: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        },
      }));
      createComputed(() => {
        const { coverage } = result;
        seen.push(
          `${result.answered}/${coverage.kind}${coverage.kind === "local-only" ? "" : `@${coverage.source}`}`,
        );
      });
    });
    expect(seen.at(-1)).toBe("settled/local-only");

    move({ kind: "partial", source: "nearby", checkpoint });
    await settle();
    expect(seen.at(-1)).toBe("settled/partial@nearby");

    move({ kind: "caught-up", source: "internet", checkpoint });
    await settle();
    expect(seen.at(-1)).toBe("settled/caught-up@internet");

    const runs = seen.length;
    move(reading);
    await settle();
    expect(seen.length).toBe(runs);
  });

  test("a call carrying no coverage reads local-only", async () => {
    const { handle } = await open();
    const { value } = await mount(() => createLiveQuery(() => allJobs(handle, "jobs-bare")));
    expect(value.coverage.kind).toBe("local-only");
  });
});

describe("createQuery — the book's dialect (ch. 9)", () => {
  const report = (r: QueryResult<{ readonly id: string }>) =>
    `${r.status}/${r.isEnabled ? "on" : "off"}/${r.answered}/${r.coverage.kind}/${
      r.data === undefined ? "∅" : r.data.map((row) => row.id).join(",")
    }`;

  test("disabled with no call, then local, then settled — one field walking the progression", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    let releaseSettled: () => void = () => undefined;
    const settledGate = new Promise<void>((resolve) => {
      releaseSettled = resolve;
    });
    const [on, setOn] = createSignal(false);
    const { value: result, settle } = await mount(() =>
      createQuery(() =>
        on()
          ? {
              "~mesh": {
                key: "jobs-all",
                live: () =>
                  handle.live(handle.db.select({ id: jobs.id }).from(jobs).orderBy(jobs.id)),
                settled: () => settledGate,
              },
            }
          : undefined,
      ),
    );
    expect(report(result)).toBe("disabled/off/none/local-only/∅");

    setOn(true);
    await settle();
    expect(report(result)).toBe("success/on/local/local-only/j1");

    releaseSettled();
    await settle();
    expect(report(result)).toBe("success/on/settled/local-only/j1");
  });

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
    expect(
      `${result.status}/${result.answered}/${result.data === undefined ? "∅" : result.data.length}/${
        result.error === undefined ? "-" : "error"
      }`,
    ).toBe("error/none/∅/error");
  });

  test("`enabled: false` opens and subscribes nothing, and flipping it true runs without re-creating", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    let opens = 0;
    let subscribers = 0;
    const call = {
      "~mesh": {
        key: "jobs-all",
        live: () => {
          opens += 1;
          const inner = handle.live(handle.db.select({ id: jobs.id }).from(jobs).orderBy(jobs.id));
          return {
            ...inner,
            subscribe: (listener: (rows: readonly { readonly id: string }[]) => void) => {
              subscribers += 1;
              const off = inner.subscribe(listener);
              return () => {
                subscribers -= 1;
                off();
              };
            },
          };
        },
        settled: () => Promise.resolve(),
      },
    };
    const [on, setOn] = createSignal(false);
    const { value: result, settle } = await mount(() =>
      createQuery(
        () => call,
        () => ({ enabled: on() }),
      ),
    );
    expect(report(result)).toBe("disabled/off/none/local-only/∅");
    expect(opens).toBe(0);
    expect(subscribers).toBe(0);

    setOn(true);
    await settle();
    expect(report(result)).toBe("success/on/settled/local-only/j1");
    expect(opens).toBe(1);
    expect(subscribers).toBe(1);

    setOn(false);
    await settle();
    expect(report(result)).toBe("disabled/off/none/local-only/∅");
    expect(subscribers).toBe(0);
  });

  test("no call and `enabled: false` produce the same disabled result", async () => {
    const { handle } = await open();
    const reportOf = (r: QueryResult<{ readonly id: string }>) =>
      [
        r.data === undefined ? "∅" : String(r.data.length),
        r.status,
        r.answered,
        r.isEnabled,
        r.error === undefined ? "-" : "error",
        r.state.size,
        r.diff.added.size,
      ].join("/");
    const { value } = await mount(() => [
      createQuery<{ readonly id: string }>(() => undefined),
      createQuery(
        () => allJobs(handle),
        () => ({ enabled: false }),
      ),
    ]);
    expect(reportOf(value[0]!)).toBe(reportOf(value[1]!));
    expect(reportOf(value[0]!)).toBe("∅/disabled/none/false/-/0/0");
  });
});
