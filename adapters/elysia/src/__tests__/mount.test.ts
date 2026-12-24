import { createMesh } from "@syncmesh/client/internal";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { createServer, partition, ranked, sqlite, syncSchema } from "@syncmesh/procedures";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Elysia } from "elysia";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { syncmesh } from "../index.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  orgId: text().notNull(),
  body: text().notNull(),
});
const org = partition("org", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: org,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});

const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const PORT = 4397;

const until = async (holds: () => Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await holds()) return true;
    await Bun.sleep(15);
  }
  return holds();
};

const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-elysia-"));
/** How many times a socket's request was judged at the door. */
let knocks = 0;
const start = async () => {
  const server = await createServer({
    schema,
    identity: createIdentity(seed(41)).unwrap(),
    now: () => T0,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    custody: {
      dataDir,
      keepaliveMs: 60_000,
      join: ["acme"],
      posture: {
        verifyJoin: (request) => {
          knocks += 1;
          return request.headers.get("x-role") !== null;
        },
      },
    },
    log: () => undefined,
  });
  const app = new Elysia().use(syncmesh(server, { rooms: "/sync" }));
  app.listen({ port: PORT });
  return { server, app };
};
let running: Awaited<ReturnType<typeof start>>;

/** A device with its own database, dialling the room as the app's sign-in would let it. */
const device = async (n: number, headers: Readonly<Record<string, string>> = {}) => {
  const mesh = (
    await createMesh({
      schema,
      identity: createIdentity(seed(n)).unwrap(),
      now: () => T0,
      transports: [
        relayTransport({
          dial: webSocketDial(`ws://localhost:${String(PORT)}/sync/acme`, {
            headers: () => headers,
          }),
          reconnectMs: 20,
        }),
      ],
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();
  const { db } = mesh.on("org:acme").unwrap();
  const held = async () => (await db.select().from(notes)).map((note) => note.id);
  return { mesh, db, held };
};

describe("the rooms of a server that keeps no door of its own, as a socket route", () => {
  beforeAll(async () => {
    running = await start();
  });
  afterAll(async () => {
    await running.app.stop();
    await running.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("the door is judged once per socket, and a refused request gets none", async () => {
    const phone = await device(7, { "x-role": "member" });
    await phone.db.insert(notes).values({ id: "d1", orgId: "acme", body: "from the device" });
    const onServer = running.server.mesh.on("org:acme").unwrap().db;
    expect(await until(async () => (await onServer.select().from(notes)).length === 1)).toBe(true);
    // what the server writes reaches the device over the same socket
    await onServer.insert(notes).values({ id: "s1", orgId: "acme", body: "from the server" });
    expect(await until(async () => (await phone.held()).includes("s1"))).toBe(true);
    // many frames crossed, and the door was asked once
    expect(knocks).toBe(1);

    const stranger = await device(8);
    await Bun.sleep(300);
    expect(await stranger.held()).toEqual([]);
    expect(knocks).toBeGreaterThan(1);
    await phone.mesh.stop();
    await stranger.mesh.stop();
  }, 20_000);
});
