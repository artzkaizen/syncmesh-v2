import { append, oplog, values, type OpLog } from "@syncmesh/docs/testing";
import { RowNotHeld, TableNotHeld, createLink } from "@syncmesh/engine";
import { parsePartitionKey, type Procedure, type RowKey } from "@syncmesh/kernel";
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
    // no document column: a one-copy node holds no row of it between batches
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

const open = async (n: number, oneCopy: boolean) => {
  let ms = T0.epochMilliseconds + n;
  return (
    await createMesh({
      schema,
      identity: createIdentity(Uint8Array.from({ length: 32 }, (_, i) => n + i)).unwrap(),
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
  const server = await open(90, true);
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

describe("what reads the whole state on a one-copy node", () => {
  test("a snapshot and a digest are refused by name, never answered short", async () => {
    const { server, stop } = await pair();
    expect(() => server.engine.snapshot()).toThrow(TableNotHeld);
    expect(() => server.engine.digest()).toThrow(TableNotHeld);
    await stop();
  });

  test("a purge, which reads every row, is refused as a value and removes nothing", async () => {
    const { server, stop } = await pair();
    const purged = await server.engine.purge({ events: () => true, rows: () => true });
    expect(purged.isErr() && purged.error._tag).toBe("StoreFailure");
    expect(await server.query?.("SELECT id FROM notes")).toEqual([["n1"]]);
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
