import { manualChangeSource, startCapture, type ChangeMappings } from "@syncmesh/cdc";
import { openEngine } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { partition, scalarText, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { openCaptureMarks } from "../capture-marks.js";
import { openStores } from "../open-stores.js";
import { openPair } from "./pair.js";

/**
 * Change capture on a server whose database is its only store (plan/api-redesign.md, 15.1, "what
 * follows"): the engine loads rows on demand, and the source's position is kept in a table of
 * its own and never as an event, which in no partition would be served to every organization.
 */
const org = partition("org");
const schema = syncSchema({
  tables: {
    tasks: {
      columns: { id: t.text().primaryKey(), orgId: t.text(), title: t.text() },
      partition: org,
      allow: ({ allow }) => ({ $default: allow }),
    },
  },
});
const mappings = {
  tasks: { collection: schema.tables.tasks, partition: (row) => `org:${scalarText(row.orgId)}` },
} satisfies ChangeMappings;
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const SERVER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 70 + i)).unwrap();

const until = async (check: () => boolean) => {
  for (let tries = 0; tries < 500 && !check(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 2));
  return check();
};

/** A one-copy server's engine and stores over one SQLite database, opened again on each call. */
const serverOver = async (driver: Awaited<ReturnType<typeof openPair>>) => {
  const stores = (await openStores(driver, { oneCopy: true })).unwrap();
  let ms = 0;
  const engine = (
    await openEngine({
      peerId: SERVER.peerId,
      clock: createHlcClock({ now: () => T0.add({ milliseconds: (ms += 1) }) }),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      merge: schema.merge,
      rows: "on-demand",
      parks: "caller",
    })
  ).unwrap();
  const rooms = async () =>
    (await driver.all("SELECT room FROM syncmesh.events ORDER BY arrival")).map(([room]) =>
      String(room),
    );
  return { engine, marks: await openCaptureMarks(driver), rooms };
};

describe("change capture on a one-copy server", () => {
  test("a captured transaction is one event per organization, and its position is no event at all", async () => {
    const driver = await openPair();
    const server = await serverOver(driver);
    const source = manualChangeSource({ name: "app" });
    const running = (
      await startCapture({ engine: server.engine, source, mappings, marks: server.marks })
    ).unwrap();
    const at = source.commit((tx) => {
      tx.insert("tasks", { id: "t1", orgId: "acme", title: "one" });
      tx.insert("tasks", { id: "t2", orgId: "globex", title: "two" });
    });
    expect(await until(() => source.pending() === 0)).toBe(true);
    // nothing in no partition: a device of a third organization is sent nothing for this
    expect(await server.rooms()).toEqual(["org:acme", "org:globex"]);
    expect(await server.marks.read("app")).toBe(at);

    // an update names a row the engine does not hold in memory: it is read by key, and placed
    const later = source.commit((tx) =>
      tx.update("tasks", "t1", { id: "t1", orgId: "acme", title: "one, edited" }),
    );
    expect(await until(() => source.pending() === 0)).toBe(true);
    expect(await server.rooms()).toEqual(["org:acme", "org:globex", "org:acme"]);
    expect(await server.marks.read("app")).toBe(later);
    running.stop();
    expect((await running.done).unwrap()).toMatchObject({ transactions: 2, events: 3 });
  });

  test("a restart resumes from the table: nothing captured again, nothing skipped", async () => {
    const driver = await openPair();
    const first = await serverOver(driver);
    const source = manualChangeSource({ name: "app" });
    const before = (
      await startCapture({ engine: first.engine, source, mappings, marks: first.marks })
    ).unwrap();
    source.commit((tx) => tx.insert("tasks", { id: "t1", orgId: "acme", title: "one" }));
    expect(await until(() => source.pending() === 0)).toBe(true);
    before.stop();
    await before.done;
    source.commit((tx) => tx.insert("tasks", { id: "t2", orgId: "acme", title: "while away" }));

    const second = await serverOver(driver);
    const after = (
      await startCapture({ engine: second.engine, source, mappings, marks: second.marks })
    ).unwrap();
    expect(await until(() => source.pending() === 0)).toBe(true);
    after.stop();
    expect((await after.done).unwrap()).toMatchObject({ transactions: 1, events: 1 });
    expect(await second.rooms()).toEqual(["org:acme", "org:acme"]);
  });

  test("a truncate, which names every row of a table, is refused by name and nothing is written", async () => {
    const server = await serverOver(await openPair());
    const source = manualChangeSource({ name: "app" });
    const running = (
      await startCapture({ ...server, source, mappings, truncateLimit: 100 })
    ).unwrap();
    source.commit((tx) => tx.truncate("tasks"));
    const ended = await running.done;
    // no table is in memory to list: the loop stops unacknowledged, and the refusal says what to do
    expect(ended.isErr() && ended.error._tag).toBe("TruncateRefused");
    expect(ended.isErr() && ended.error.message).toContain("loads rows on demand");
    expect(source.pending()).toBe(1);
    expect(await server.rooms()).toEqual([]);
  });
});
