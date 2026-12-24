import "./dom.js";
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
import { gt } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { act, createElement, useState } from "react";

import { useCan } from "../use-can.js";
import { useLiveQuery } from "../use-live-query.js";
import { usePresence } from "../use-presence.js";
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

/** Mounts an element and returns the root plus a settle that flushes effects and async updates. */
describe("useLiveQuery", () => {
  test("rows arrive, one render per change, none for an untouched result, and a changed filter re-subscribes", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    const renders: string[] = [];
    let raise: () => void = () => undefined;
    const List = () => {
      const [floor, setFloor] = useState(0);
      raise = () => setFloor(2);
      const { data, isPending } = useLiveQuery({
        "~mesh": {
          key: `jobs>${floor}`,
          live: () =>
            handle.live(
              handle.db
                .select({ id: jobs.id })
                .from(jobs)
                .where(gt(jobs.rank, floor))
                .orderBy(jobs.id),
            ),
          settled: () => Promise.resolve(),
        },
      });
      renders.push(`${isPending ? "…" : data.map((r) => r.id).join(",")}@${floor}`);
      return null;
    };
    const { settle } = await mount(createElement(List));
    expect(renders.at(-1)).toBe("j1@0");

    await act(async () => {
      await handle.db.insert(jobs).values({ id: "j2", title: "two", rank: 3 });
    });
    await settle();
    expect(renders.at(-1)).toBe("j1,j2@0");
    const before = renders.length;

    // an update that leaves this result unchanged renders nothing
    await act(async () => {
      await handle.db.insert(jobs).values({ id: "j0", title: "zero", rank: 0 });
    });
    await settle();
    expect(renders.length).toBe(before);

    // a changed filter is a changed key: fresh subscription, fresh rows
    await act(async () => raise());
    await settle();
    expect(renders.at(-1)).toBe("j2@2");
  });
});

describe("useCan", () => {
  test("flips the moment a grant registers", async () => {
    const listeners = new Set<() => void>();
    let allowed = false;
    // `api.jobs.create.can(input)`, as the hook sees it: a verdict to ask for, and the grant feed
    const rehearsal = {
      key: "jobs.create:{orgId:acme}",
      run: () => Promise.resolve({ isOk: () => allowed }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const seen: boolean[] = [];
    const Button = () => {
      seen.push(useCan(rehearsal));
      return null;
    };
    await mount(createElement(Button));
    expect(seen.at(-1)).toBe(false);
    await act(async () => {
      allowed = true;
      for (const listener of listeners) listener();
    });
    expect(seen.at(-1)).toBe(true);
  });

  /**
   * A rehearsal holds its handle until it rolls back, so one started per render queues every write
   * the screen makes behind it. Before the handle took turns it was worse than waste: a rehearsal
   * still open when an ordinary write committed was committed along with it, and a component that
   * rehearsed `delete` while bumping a counter deleted the row it was showing.
   */
  test("rehearses once per key, however many times the component renders", async () => {
    let runs = 0;
    // `can(input)` builds a fresh descriptor per call, which is what the old dependency list saw
    const descriptor = () => ({
      key: "jobs.delete:{id:1}",
      run: () => {
        runs += 1;
        return Promise.resolve({ isOk: () => true });
      },
      subscribe: () => () => undefined,
    });
    let rerender: () => void = () => undefined;
    const Row = () => {
      const [, bump] = useState(0);
      rerender = () => bump((n) => n + 1);
      useCan(descriptor());
      return null;
    };
    await mount(createElement(Row));
    expect(runs).toBe(1);
    for (let i = 0; i < 5; i += 1) await act(async () => rerender());
    expect(runs).toBe(1);
  });
});

describe("the done-when", () => {
  test("200 live queries, a 5,000-event catch-up, one render each", async () => {
    const { engine, handle } = await open();
    const counts = Array.from({ length: 200 }, () => 0);
    const Item = ({ index }: { readonly index: number }) => {
      counts[index] = (counts[index] ?? 0) + 1;
      useLiveQuery({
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
      });
      return null;
    };
    const { settle } = await mount(
      createElement(
        "div",
        null,
        ...Array.from({ length: 200 }, (_, index) => createElement(Item, { index, key: index })),
      ),
    );
    const afterMount = [...counts];

    // another author's 5,000 events arrive as one batch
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
    await act(async () => {
      (await engine.receiveBatch(entries)).unwrap();
    });
    await settle();

    const extra = counts.map((n, i) => n - (afterMount[i] ?? 0));
    expect(Math.max(...extra)).toBe(1); // one fold batch, one render
    expect(Math.min(...extra)).toBe(1); // and every query's rows really changed
  }, 30_000);
});

describe("usePresence", () => {
  test("renders who is here, once per change, and not when the set is unchanged", async () => {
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
    const renders: string[] = [];
    const Cursors = () => {
      const here = usePresence(topic);
      renders.push(here.map((p) => `${p.peerId}@${p.value.x}`).join(","));
      return null;
    };
    await mount(createElement(Cursors));
    expect(renders.at(-1)).toBe("");

    const alice = { peerId: "a", value: { x: 1 } };
    await act(async () => {
      people = [alice];
      notify();
    });
    expect(renders.at(-1)).toBe("a@1");

    // the same entries again: a store that conflated to no change costs no render
    const before = renders.length;
    await act(async () => {
      people = [alice];
      notify();
    });
    expect(renders.length).toBe(before);

    await act(async () => {
      people = [];
      notify();
    });
    expect(renders.at(-1)).toBe("");
  });
});

describe("useLiveQuery — settled is not for good", () => {
  test("a call that settled and no longer has reads local, until it settles again", async () => {
    const { handle } = await open();
    await handle.db.insert(jobs).values({ id: "j1", title: "one", rank: 1 });
    // the connection the server answered over: up, then dropped, then up again
    let settle = (): void => undefined;
    let settled: Promise<void> = Promise.resolve();
    const unsettled = new Set<() => void>();
    const drop = (): void => {
      settled = new Promise<void>((resolve) => (settle = resolve));
      for (const listener of unsettled) listener();
    };

    const seen: string[] = [];
    const Screen = () => {
      const { answered } = useLiveQuery({
        "~mesh": {
          key: "jobs-settling",
          live: () => handle.live(handle.db.select({ id: jobs.id }).from(jobs).orderBy(jobs.id)),
          settled: () => settled,
          onUnsettled: (listener) => {
            unsettled.add(listener);
            return () => void unsettled.delete(listener);
          },
        },
      });
      seen.push(answered);
      return null;
    };

    const mounted = await mount(createElement(Screen));
    await mounted.settle();
    expect(seen.at(-1)).toBe("settled");

    await act(async () => drop());
    await mounted.settle();
    expect(seen.at(-1)).toBe("local");

    await act(async () => settle());
    await mounted.settle();
    expect(seen.at(-1)).toBe("settled");
    await act(async () => mounted.root.unmount());
    expect(unsettled.size).toBe(0);
  });
});

describe("useLiveQuery — a read that failed", () => {
  /**
   * The regression behind a detail panel that said "that issue is not on this device" about a row
   * the list beside it was still drawing.
   *
   * `answered` used to be `!isPending`, and a read that threw is neither pending nor successful —
   * so the failed read was handed to the caller as a ready one with no rows, which every
   * empty-state branch in the repository reads as "there is nothing here". Absence has to come
   * from the store having answered; a query this device could not run has told it nothing.
   */
  test("a read that threw never answers, so no empty state can be drawn over it", async () => {
    const { handle } = await open();
    const ghost = sqliteTable("ghost", { id: text().primaryKey() });
    const seen: string[] = [];
    const Screen = () => {
      const { data, isPending, answered, error } = useLiveQuery({
        "~mesh": {
          key: "ghost",
          live: () => handle.live(handle.db.select({ id: ghost.id }).from(ghost)),
          settled: () => Promise.resolve(),
        },
      });
      seen.push(
        `${isPending ? "pending" : "read"}/${answered}/${data.length}/${error === undefined ? "-" : "error"}`,
      );
      return null;
    };

    const { settle } = await mount(createElement(Screen));
    await settle();
    // it has answered nothing, which is what an empty state is read from, and the reason is carried up
    expect(seen.at(-1)).toBe("read/none/0/error");
  });
});
