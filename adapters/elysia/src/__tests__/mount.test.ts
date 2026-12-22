import { createPlaintextVault } from "@syncmesh/client";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { createClient, createServer, mutation, query, sqlite } from "@syncmesh/procedures";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Elysia } from "elysia";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { syncmesh } from "../index.js";

const notes = sqliteTable("notes", { id: text().primaryKey(), body: text().notNull() });
const org = partition("org", { roles: ladder("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member"), update: role("admin") }),
    },
  },
});

const inOrg = z.object({ orgId: z.string() });
const procedures = {
  notes: {
    list: query
      .route({ method: "GET", path: "/orgs/{orgId}/notes" })
      .input(inOrg)
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    add: mutation
      .route({ method: "POST", path: "/orgs/{orgId}/notes" })
      .input(inOrg.extend({ id: z.string(), body: z.string().min(1) }))
      .handler(async ({ db, input }) => {
        await db.insert(notes).values({ id: input.id, body: input.body });
      }),
    rename: mutation
      .route({ method: "PUT", path: "/orgs/{orgId}/notes/{id}" })
      .input(inOrg.extend({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input }) => {
        await db.update(notes).set({ body: input.body }).where(eq(notes.id, input.id));
      }),
  },
};

const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const PORT = 4397;
const BASE = `http://localhost:${String(PORT)}`;

const until = async (holds: () => Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await holds()) return true;
    await Bun.sleep(15);
  }
  return holds();
};

/** The app's sign-in for this test: a header names the role, and no header is nobody. */
const roleHeader = (request: Request) => request.headers.get("x-role");

const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-elysia-"));
/** How many times a socket's request was judged at the door. */
let knocks = 0;
const start = async () => {
  const server = await createServer({
    schema,
    procedures,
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
          return roleHeader(request) !== null;
        },
      },
    },
    log: () => undefined,
  });
  const app = new Elysia()
    .use(
      syncmesh(server, {
        rooms: "/sync",
        caller: (request) => {
          const role = roleHeader(request);
          return role === null
            ? undefined
            : { account: `acct_${role}`, role, partitions: ["org:acme"] };
        },
      }),
    )
    .get("/health", () => ({ ok: true }));
  app.listen({ port: PORT });
  return { server, app };
};
let running: Awaited<ReturnType<typeof start>>;

const call = async (
  method: string,
  path: string,
  role?: string,
  body?: Readonly<Record<string, string>>,
  origin = BASE,
) => {
  const headers = new Headers({ origin });
  if (role !== undefined) headers.set("x-role", role);
  const init = { method, headers };
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    Object.assign(init, { body: JSON.stringify(body) });
  }
  const answered = await fetch(`${BASE}${path}`, init);
  const sent = await answered.text();
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, matched by each expectation
  const parsed: unknown = sent === "" ? null : JSON.parse(sent);
  return { status: answered.status, body: parsed };
};

/** A device with its own database, dialling the room as the app's sign-in would let it. */
const device = async (role?: string) => {
  const client = createClient({
    schema,
    procedures,
    now: () => T0,
    vault: createPlaintextVault(),
    transports: [
      relayTransport({
        dial: webSocketDial(`ws://localhost:${String(PORT)}/sync/acme`, {
          headers: () => (role === undefined ? {} : { "x-role": role, origin: BASE }),
        }),
        reconnectMs: 20,
      }),
    ],
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    log: () => undefined,
  });
  await client.$ready;
  return client;
};
const ACME = { orgId: "acme" };

describe("syncmesh as an Elysia plugin", () => {
  beforeAll(async () => {
    running = await start();
  });
  afterAll(async () => {
    await running.app.stop();
    await running.server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a procedure is a route of the app, run as whoever the app says is calling", async () => {
    expect(await call("GET", "/health")).toMatchObject({ status: 200 });
    const added = await call("POST", "/orgs/acme/notes", "member", { id: "n1", body: "first" });
    expect(added.status).toBe(200);
    expect(await call("GET", "/orgs/acme/notes", "member")).toEqual({
      status: 200,
      body: [{ id: "n1", body: "first" }],
    });

    // nobody neither reads nor writes
    const unread = await call("GET", "/orgs/acme/notes");
    expect(unread).toMatchObject({ status: 401, body: { code: "SignedOut" } });
    const unsigned = await call("POST", "/orgs/acme/notes", undefined, { id: "n2", body: "x" });
    expect(unsigned).toMatchObject({ status: 401, body: { code: "SignedOut" } });

    // the schema decides, by the caller's role
    const renamed = { body: "renamed" };
    expect(await call("PUT", "/orgs/acme/notes/n1", "member", renamed)).toMatchObject({
      status: 403,
      body: { code: "PolicyDenied" },
    });
    // the path wins over the body: the note the route names is the note that changes
    const smuggled = { ...renamed, id: "other", orgId: "elsewhere" };
    expect((await call("PUT", "/orgs/acme/notes/n1", "admin", smuggled)).status).toBe(200);
    expect((await call("GET", "/orgs/acme/notes", "admin")).body).toEqual([
      { id: "n1", body: "renamed" },
    ]);

    // input the procedure's schema refuses is a 400, and a caller's role holds only where given
    expect(await call("POST", "/orgs/acme/notes", "member", { id: "n3", body: "" })).toMatchObject({
      status: 400,
      body: { code: "InputInvalid" },
    });
    const elsewhere = await call("POST", "/orgs/globex/notes", "member", { id: "g1", body: "x" });
    expect(elsewhere.status).toBe(403);
  });

  test("a route the mount runs itself is held to the door of the server it was given", async () => {
    // this server reads no sign-in: the mount's own `caller` does, so which pages may ask is the
    // host's to say, as it was before a server had a door
    const sent = { id: "partner", body: "from a partner's page" };
    const elsewhere = await call(
      "POST",
      "/orgs/acme/notes",
      "member",
      sent,
      "https://partner.example",
    );
    expect(elsewhere.status).toBe(200);
    const held = (await call("GET", "/orgs/acme/notes", "member")).body;
    expect(JSON.stringify(held)).toContain("partner");
  });

  test("the rooms are a socket route: the door is judged once per socket, and a refused request gets none", async () => {
    knocks = 0;
    const phone = await device("member");
    (await phone.notes.add({ ...ACME, id: "d1", body: "from the device" }).committed).unwrap();
    const onServer = async () =>
      (await running.server.api.notes.list(ACME)["~mesh"].run()).map((note) => note.id);
    expect(await until(async () => (await onServer()).includes("d1"))).toBe(true);
    // what a route wrote on the server reaches the device over the same socket
    await call("POST", "/orgs/acme/notes", "member", { id: "n9", body: "from a route" });
    const held = async (client: typeof phone) =>
      (await client.notes.list(ACME)).unwrap().data.map((note) => note.id);
    expect(await until(async () => (await held(phone)).includes("n9"))).toBe(true);
    // many frames crossed, and the door was asked once
    expect(knocks).toBe(1);

    const stranger = await device();
    await Bun.sleep(300);
    expect(await held(stranger)).toEqual([]);
    expect(knocks).toBeGreaterThan(1);
    await phone.$close();
    await stranger.$close();
  }, 20_000);
});
