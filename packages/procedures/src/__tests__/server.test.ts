import type { SocketData } from "@syncmesh/relay";

import { createMesh } from "@syncmesh/client/internal";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { panic } from "@syncmesh/result";
import { ladder, local, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, decodeCbor } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { AuthorityHandlers } from "../api.js";
import type { LogEntry } from "../index.js";

import { createServer, httpLink, mutation, query, sqlite } from "../index.js";

const rooms = sqliteTable("rooms", { id: text().primaryKey(), name: text().notNull() });

const schema = syncSchema({
  tables: {
    rooms: { columns: { id: t.text().primaryKey(), name: t.text() }, partition: local },
  },
});

const procedures = {
  rooms: {
    list: query.handler(({ db }) => db.select().from(rooms)),
    reserveName: mutation
      .route({ method: "POST", path: "/room-names", tags: ["Rooms"] })
      .input(z.object({ name: z.string().min(1) }))
      .output(z.object({ roomId: z.string() }))
      .errors({ NAME_TAKEN: { message: "That name is already reserved" } })
      .authority(),
    add: mutation
      .input(z.object({ id: z.string(), name: z.string() }))
      .handler(async ({ input, db }) => {
        await db.insert(rooms).values(input);
        return { added: input.id };
      }),
  },
};

/** The gate: uniqueness is a global invariant, so the write happens here or not at all. */
const handlers = {
  rooms: {
    reserveName: async ({ input, db, errors }) => {
      const held = await db.select().from(rooms).where(eq(rooms.name, input.name));
      if (held.length > 0) throw (errors.NAME_TAKEN ?? (() => new Error("declared")))();
      const roomId = `room-${input.name}`;
      await db.insert(rooms).values({ id: roomId, name: input.name });
      return { roomId };
    },
  },
} satisfies AuthorityHandlers<typeof procedures>;

const identity = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 30 + i)).unwrap();

/** A device's own schema for the custody test: what it writes into the room, ungranted. */
const notes = sqliteTable("notes", { id: text().primaryKey(), body: text().notNull() });
const org = partition("org", { roles: ladder("member") });
const deviceSchema = () =>
  syncSchema({
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), body: t.text() },
        partition: org,
        allow: ({ role }) => ({ $default: role("member") }),
      },
    },
  });
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const device = async (url: string, n: number) =>
  (
    await createMesh({
      schema: deviceSchema(),
      identity: createIdentity(seed(n)).unwrap(),
      now: () => T0,
      transports: [relayTransport({ dial: webSocketDial(url), reconnectMs: 20 })],
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();
const until = async (check: () => Promise<boolean>, ms = 5000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return check();
};

describe("createServer — a node with extra duties", () => {
  test("the gate decides over HTTP: first ask reserved, second refused by name", async () => {
    const server = await createServer({
      schema,
      procedures,
      handlers,
      identity,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    });
    const served = Bun.serve({ port: 0, fetch: (request) => server.fetch(request) });
    try {
      const link = httpLink(`http://localhost:${served.port}`);
      const reserve = server.routes[1] ?? panic("the router has three procedures");

      const first = await link("rooms.reserveName", { name: "annex" }, { route: reserve });
      expect(first.unwrap()).toEqual({ roomId: "room-annex" });

      const second = await link("rooms.reserveName", { name: "annex" }, { route: reserve });
      const refusal = second.match({ ok: () => undefined, err: (e) => e });
      expect(refusal !== undefined && "tag" in refusal && refusal.tag).toBe("NAME_TAKEN");

      // the row the gate wrote is ordinary state, readable through the same procedures
      expect(await server.api.rooms.list()["~mesh"].run()).toEqual([
        { id: "room-annex", name: "annex" },
      ]);
    } finally {
      await served.stop(true);
      await server.stop();
    }
  });

  test("a host with its own router serves the routes and calls by name, with no handler mounted", async () => {
    const server = await createServer({
      schema,
      procedures,
      handlers,
      identity,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    });
    try {
      // every procedure is a route: the one that declared a path at it, the other by its name
      expect(
        server.routes.map((route) => [route.name, route.kind, route.method, route.path]),
      ).toEqual([
        ["rooms.list", "query", "POST", "/rooms/list"],
        ["rooms.reserveName", "authority", "POST", "/room-names"],
        ["rooms.add", "mutation", "POST", "/rooms/add"],
      ]);
      const route = server.routes[1] ?? panic("the router has three procedures");
      expect(route).toMatchObject({
        tags: ["Rooms"],
        params: [],
        errors: { NAME_TAKEN: { message: "That name is already reserved" } },
      });
      // the schemas travel with the route, so the host validates and documents with the procedure's own
      expect(route?.input?.["~standard"].validate({ name: "" })).toHaveProperty("issues");
      expect(route?.output?.["~standard"].validate({ roomId: "r" })).toEqual({
        value: { roomId: "r" },
      });

      expect(await server.call("rooms.reserveName", { name: "annex" })).toEqual({
        outcome: "answered",
        data: { roomId: "room-annex" },
      });
      const again = await server.call("rooms.reserveName", { name: "annex" });
      expect(again).toMatchObject({ outcome: "refused", error: { _tag: "NAME_TAKEN" } });
      expect(await server.call("rooms.list", undefined)).toEqual({
        outcome: "answered",
        data: [{ id: "room-annex", name: "annex" }],
      });
      // a write answers once it has committed, with what the handler returned
      expect(await server.call("rooms.add", { id: "r2", name: "attic" })).toMatchObject({
        outcome: "answered",
        data: { data: { added: "r2" } },
      });
      expect(await server.call("rooms.list", undefined)).toMatchObject({
        outcome: "answered",
        data: [{ id: "room-annex" }, { id: "r2" }],
      });
      expect(await server.call("rooms.missing", undefined)).toEqual({
        outcome: "unknown",
        name: "rooms.missing",
      });

      // the description is read off the same routes, with the real schemas and nothing passed in
      const spec = server.openapi({ title: "Rooms", version: "1.0.0" });
      expect(spec.paths["/room-names"]?.post).toMatchObject({
        operationId: "rooms.reserveName",
        tags: ["Rooms"],
        requestBody: {
          content: {
            "application/json": { schema: { properties: { name: { minLength: 1 } } } },
          },
        },
        responses: {
          "200": {
            content: {
              "application/json": { schema: { properties: { roomId: { type: "string" } } } },
            },
          },
        },
      });
      expect(Object.keys(spec.paths)).toEqual(["/rooms/list", "/room-names", "/rooms/add"]);
    } finally {
      await server.stop();
    }
  });
});

describe("createServer — custody on the server's own port", () => {
  test("one Bun.serve answers procedures, upgrades sockets onto rooms, and describes a room on GET", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-inline-custody-"));
    const server = await createServer({
      schema,
      procedures,
      handlers,
      identity,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      custody: { dataDir, keepaliveMs: 60_000 },
    });
    const websocket = server.websocket ?? panic("inline custody carries Bun's socket callbacks");
    const served = Bun.serve<SocketData>({
      port: 0,
      fetch: (request, self) => server.fetch(request, self),
      websocket,
    });
    try {
      const http = `http://localhost:${String(served.port)}`;
      const ws = `ws://localhost:${String(served.port)}/rooms`;

      // a procedure, on the port custody shares
      const link = httpLink(http);
      const reserve = server.routes[1] ?? panic("the router has three procedures");
      expect(
        (await link("rooms.reserveName", { name: "annex" }, { route: reserve })).unwrap(),
      ).toEqual({ roomId: "room-annex" });

      // two devices through the same port converge on the `rooms` room
      const a = await device(ws, 7);
      const b = await device(ws, 160);
      await Promise.all([a.ready(), b.ready()]);
      const ha = a.on("org:acme").unwrap();
      const hb = b.on("org:acme").unwrap();
      await ha.db.insert(notes).values({ id: "n1", body: "from a" });
      expect(await until(async () => (await hb.db.select().from(notes)).length === 1)).toBe(true);

      // the room described, as JSON to a browser and as the wire's own bytes to a device
      const described = await fetch(`${http}/rooms`);
      expect(described.headers.get("content-type")).toBe("application/json");
      expect(await described.json()).toMatchObject({
        room: "rooms",
        relay: server.custody?.peerId,
        clients: 2,
      });
      const bytes = await fetch(`${http}/rooms`, { headers: { accept: "application/cbor" } });
      expect(bytes.headers.get("content-type")).toBe("application/cbor");
      const decoded = decodeCbor(new Uint8Array(await bytes.arrayBuffer())).unwrap();
      expect(decoded instanceof Map && decoded.get("room")).toBe("rooms");

      // without Bun's server in hand an upgrade cannot be taken, and the answer says so
      const bare = await server.fetch(
        new Request(`${http}/rooms`, { headers: { upgrade: "websocket" } }),
      );
      expect(bare.status).toBe(426);

      await a.stop();
      await b.stop();
    } finally {
      await served.stop(true);
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("createServer — the node holds what its rooms hold", () => {
  const serverKey = createIdentity(seed(41)).unwrap();
  const notesApi = {
    notes: {
      list: query
        .input(z.object({ orgId: z.string() }))
        .handler(({ db }) => db.select().from(notes)),
      add: mutation
        .input(z.object({ orgId: z.string(), id: z.string(), body: z.string() }))
        .handler(async ({ input, db }) => {
          await db.insert(notes).values({ id: input.id, body: input.body });
        }),
    },
  };
  const start = (dataDir: string, entries: LogEntry[] = []) =>
    createServer({
      schema: deviceSchema(),
      procedures: notesApi,
      identity: serverKey,
      now: () => T0,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      custody: { dataDir, keepaliveMs: 60_000, join: ["acme"] },
      log: (entry) => entries.push(entry),
    });
  const ids = async (server: Awaited<ReturnType<typeof start>>) =>
    (await server.api.notes.list({ orgId: "acme" })["~mesh"].run())
      .map((note) => note.id)
      .sort((a, b) => a.localeCompare(b));

  test("with no socket to itself: a device's write reaches the server's node, and the server's reaches the device", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-join-"));
    const server = await start(dataDir);
    const websocket = server.websocket ?? panic("inline custody carries Bun's socket callbacks");
    const served = Bun.serve<SocketData>({
      port: 0,
      fetch: (request, self) => server.fetch(request, self),
      websocket,
    });
    try {
      // the server's own node is on the room, and nothing dialled the port to put it there
      expect([...server.$status.get().sources.keys()]).toEqual(["custody:acme"]);
      const phone = await device(`ws://localhost:${String(served.port)}/acme`, 7);
      await phone.ready();
      const onPhone = phone.on("org:acme").unwrap();
      await onPhone.db.insert(notes).values({ id: "from-device", body: "written on the device" });
      expect(await until(async () => (await ids(server)).includes("from-device"))).toBe(true);

      (
        await server.api.notes.add({ orgId: "acme", id: "from-server", body: "s" }).committed
      ).unwrap();
      expect(await until(async () => (await onPhone.db.select().from(notes)).length === 2)).toBe(
        true,
      );
      await phone.stop();
    } finally {
      await served.stop(true);
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("a node that comes back with an empty store under the key its room knows takes its writes back, and says so", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-rejoin-"));
    try {
      const first = await start(dataDir);
      (await first.api.notes.add({ orgId: "acme", id: "one", body: "1" }).committed).unwrap();
      const last = (
        await first.api.notes.add({ orgId: "acme", id: "two", body: "2" }).committed
      ).unwrap();
      // the room's log on disk holds both before the process goes: what `synced` answers (D42)
      (await first.mesh.synced({ event: last.eventId })).unwrap();
      await first.stop();

      // the same key, the same room log on disk, and a store that holds nothing
      const entries: LogEntry[] = [];
      const second = await start(dataDir, entries);
      try {
        expect(await until(async () => (await ids(second)).join() === "one,two")).toBe(true);
        // it numbers above what it wrote before, so the room keeps both the old and the new
        const written = await second.api.notes.add({ orgId: "acme", id: "three", body: "3" })
          .committed;
        expect(String(written.unwrap().eventId)).toBe(`${serverKey.peerId}-3`);
        const said = entries.find((entry) => entry.event === "mesh.store.empty");
        expect(said).toMatchObject({ level: "warn", fields: { events: 2 } });
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);
});
