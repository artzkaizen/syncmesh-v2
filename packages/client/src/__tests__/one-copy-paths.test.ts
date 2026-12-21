import { append, oplog, values, type OpLog } from "@syncmesh/docs/testing";
import { RowNotHeld, TableNotHeld, createLink } from "@syncmesh/engine";
import { createHlc, parsePartitionKey, type Procedure, type RowKey } from "@syncmesh/kernel";
import { panic } from "@syncmesh/result";
import { drizzleTable, from, partition, syncSchema, type DocumentAdapter } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { blob, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";

/**
 * A node whose database is its only store (plan/api-redesign.md, 15.1) holds no row in memory
 * between batches. Each path here read the whole state, or a row by key outside a batch, and
 * threw where a server ran it: what each does now, on a real node over SQLite beside a device.
 */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  title: text().notNull().default(""),
  content: blob({ mode: "buffer" }),
});
const tasks = sqliteTable("tasks", { id: text().primaryKey() });
const workspace = partition("workspace");
const OPLOG_COLUMN = { id: "oplog@1" } satisfies DocumentAdapter<OpLog>;
const schema = syncSchema({
  tables: {
    notes: drizzleTable(notes, {
      partition: workspace,
      merge: { content: OPLOG_COLUMN },
      derive: { title: from("content", (doc: OpLog) => values(doc).join(" ")) },
      allow: ({ allow }) => ({ $default: allow }),
    }),
    // a one-copy node holds no row of either table between batches
    tasks: drizzleTable(tasks, {
      partition: workspace,
      allow: ({ allow }) => ({ $default: allow }),
    }),
  },
});
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixture names; naming rules are not under test */
const N1 = "n1" as RowKey;
const CREATE = "notes.create" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
const W1 = parsePartitionKey("workspace:w1").unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const FAST = {
  idle: Temporal.Duration.from({ milliseconds: 5 }),
  max: Temporal.Duration.from({ milliseconds: 20 }),
};
const { name: table, columnNames } = schema.tables.notes;
const address = { table, key: N1, column: columnNames.content };

const identity = (n: number) =>
  createIdentity(Uint8Array.from({ length: 32 }, (_, i) => n + i)).unwrap();
const SERVER = 90;

const open = async (n: number, oneCopy: boolean) => {
  let ms = T0.epochMilliseconds + n;
  return (
    await createMesh({
      schema,
      identity: identity(n),
      now: () => Temporal.Instant.fromEpochMilliseconds((ms += 1)),
      storage: sqlite({ driver: bunSqliteDriver(":memory:"), oneCopy }),
      documents: { adapters: [oplog()], pacing: FAST },
      transports: [],
    })
  ).unwrap();
};
type Node = Awaited<ReturnType<typeof open>>;

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end)
    await new Promise((resolve) => setTimeout(resolve, 5));
  return check();
};
const title = async (node: Node) =>
  (await node.query?.("SELECT title FROM notes WHERE id = 'n1'"))?.[0]?.[0];
const opened = async (node: Node) =>
  (await node.docs?.open<OpLog>(address))?.unwrap() ?? panic("this node keeps documents");

/** A device and a one-copy node, linked, with one note the device made. */
const pair = async () => {
  const device = await open(40, false);
  const server = await open(SERVER, true);
  const link = createLink(device.engine, server.engine);
  (
    await device.engine.mutate(
      CREATE,
      (tx) => tx.insert(table, N1, new Map([[columnNames.id, "n1"]])),
      { partition: W1 },
    )
  ).unwrap();
  await link.flush();
  const stop = async () => {
    link.close();
    await device.stop();
    await server.stop();
  };
  return { device, server, link, stop };
};

describe("a document column on a one-copy node", () => {
  test("a device's edit is folded into the server's table, and the server's own edit reaches the device", async () => {
    const { device, server, link, stop } = await pair();
    const onDevice = await opened(device);
    append(onDevice.value, "hello");
    (await onDevice.flush()).unwrap();
    await link.flush();
    // the derived column is in the app's own table on the server, and the edit in its doc log
    expect(await until(async () => (await title(server)) === "hello")).toBe(true);
    expect((await server.engine.docLog()).unwrap()).toHaveLength(1);

    const onServer = await opened(server);
    expect(values(onServer.value)).toEqual(["hello"]);
    append(onServer.value, "world");
    (await onServer.flush()).unwrap();
    await link.flush();
    expect(await until(() => values(onDevice.value).length === 2)).toBe(true);
    expect(await until(async () => (await title(device)) === (await title(server)))).toBe(true);
    await stop();
  });

  test("a row and its document written in one event by the server itself", async () => {
    const { device, server, link, stop } = await pair();
    const docs = server.docs ?? panic("this node keeps documents");
    const event = (
      await docs.mutate(CREATE, (_tx, writes) =>
        writes.change<OpLog>(address, (doc) => append(doc, "first")),
      )
    ).unwrap();
    expect(event.changes.map((c) => c.kind)).toEqual(["doc"]);
    await link.flush();
    expect(await until(async () => (await title(device)) === "first")).toBe(true);
    expect(await title(server)).toBe("first");
    await stop();
  });
});

describe("a document table on a one-copy node is read by key", () => {
  test("no row of it is in memory before a document is opened, while it is open the row is, and after it none", async () => {
    const { device, server, link, stop } = await pair();
    const onDevice = await opened(device);
    append(onDevice.value, "hello");
    (await onDevice.flush()).unwrap();
    await link.flush();
    expect(await until(async () => (await title(server)) === "hello")).toBe(true);
    const rows = server.engine["~rows"] ?? panic("this node loads rows on demand");
    expect(await until(() => rows.held() === 0)).toBe(true);
    expect(() => server.engine.row(table, N1)).toThrow(RowNotHeld);
    expect(() => server.engine.state().get(table)?.size).toThrow(TableNotHeld);

    const onServer = await opened(server);
    // an open replica keeps its row: a fold is delivered to it from code that cannot wait
    expect(server.engine.row(table, N1)?.get(columnNames.id)).toBe("n1");
    append(onDevice.value, "again");
    (await onDevice.flush()).unwrap();
    await link.flush();
    expect(await until(() => values(onServer.value).length === 2)).toBe(true);
    (await onServer.close()).unwrap();
    expect(await until(() => rows.held() === 0)).toBe(true);
    expect(() => server.engine.row(table, N1)).toThrow(RowNotHeld);
    await stop();
  });

  test("a document's head, tail and lineages are read by key, and it is materialised and checkpointed", async () => {
    const { device, server, link, stop } = await pair();
    const onDevice = await opened(device);
    append(onDevice.value, "hello");
    (await onDevice.flush()).unwrap();
    await link.flush();
    expect(await until(async () => (await title(server)) === "hello")).toBe(true);
    const docs = server.docs ?? panic("this node keeps documents");
    expect((await server.engine.docHead(address)).unwrap()?.tailCount).toBe(1);
    expect((await server.engine.docTail(address)).unwrap().updates).toHaveLength(1);
    expect((await docs.lineages(address)).unwrap()).toHaveLength(1);
    (await docs.materialise(address)).unwrap();
    expect((await server.engine.docHead(address)).unwrap()?.tailCount).toBe(0);
    const made = (
      await docs.checkpoint(address, identity(SERVER), createHlc(T0.epochMilliseconds, 0))
    ).unwrap();
    expect(made.snapshot.length).toBeGreaterThan(0);
    // the app's own column holds the snapshot, and nothing was left in memory to do it
    expect((await server.query?.("SELECT content FROM notes WHERE id = 'n1'"))?.[0]?.[0]).toEqual(
      made.snapshot,
    );
    expect(server.engine["~rows"]?.held()).toBe(0);
    await stop();
  });

  test("rederive names its documents by their heads, since no table can be walked", async () => {
    const { device, server, link, stop } = await pair();
    const onDevice = await opened(device);
    append(onDevice.value, "hello");
    (await onDevice.flush()).unwrap();
    await link.flush();
    expect(await until(async () => (await title(server)) === "hello")).toBe(true);
    let derived = 0;
    server.engine.onFoldBatch((batch) => {
      if (batch.source === "derive") derived += 1;
    });
    await server.docs?.rederive();
    expect(derived).toBe(1);
    expect(await title(server)).toBe("hello");
    await stop();
  });
});

describe("what reads the whole state on a one-copy node", () => {
  test("a snapshot and a digest are refused by name, never answered short", async () => {
    const { server, stop } = await pair();
    expect(() => server.engine.snapshot()).toThrow(TableNotHeld);
    expect(() => server.engine.digest()).toThrow(TableNotHeld);
    await stop();
  });

  test("a purge, which reads every row and the whole log, is refused by name before anything is read", async () => {
    const { server, stop } = await pair();
    const purged = await server.engine.purge({ events: () => true, rows: () => true });
    expect(purged.isErr() && purged.error._tag).toBe("HoldsNoTable");
    expect(purged.isErr() && purged.error.message).toContain("nothing was removed");
    expect(await server.query?.("SELECT id FROM notes")).toEqual([["n1"]]);
    expect(await server.query?.("SELECT COUNT(*) FROM syncmesh.events")).toEqual([[1]]);
    await stop();
  });

  test("compact, which would cut the one log under every room, is refused by name", async () => {
    const { server, stop } = await pair();
    const compacted = await server.engine.compact({ now: T0 });
    expect(compacted.isErr() && compacted.error._tag).toBe("HoldsNoTable");
    expect(compacted.isErr() && compacted.error.message).toContain("trimmed by its rooms");
    expect(await server.query?.("SELECT COUNT(*) FROM syncmesh.events")).toEqual([[1]]);
    await stop();
  });

  test("a workspace, which reads its rows from memory, is refused as a value", async () => {
    const { server, stop } = await pair();
    const opened = server.workspace({ account: "one", partition: W1 });
    expect(opened.isErr() && opened.error.message).toContain("opens no workspace");
    await stop();
  });

  test("a row of a table it does not keep whole is read by key through engine.read, never as absent", async () => {
    const { device, server, link, stop } = await pair();
    const { name: plainTable, columnNames: plainColumns } = schema.tables.tasks;
    (
      await device.engine.mutate(
        CREATE,
        (tx) => tx.insert(plainTable, N1, new Map([[plainColumns.id, "n1"]])),
        { partition: W1 },
      )
    ).unwrap();
    await link.flush();
    expect(() => server.engine.row(plainTable, N1)).toThrow(RowNotHeld);
    expect(() => server.engine.state().get(plainTable)?.size).toThrow(TableNotHeld);
    const read = await server.engine.read(() => server.engine.row(plainTable, N1));
    expect(read?.get(plainColumns.id)).toBe("n1");
    expect(await server.engine.read(() => server.engine.rowPartition(plainTable, N1))).toBe(W1);
    await stop();
  });
});
