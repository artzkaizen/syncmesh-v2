import type { Caller, ServerHandlers } from "@syncmesh/procedures";

import { seed } from "@syncmesh/kernel/test-fixtures";
import {
  createServer,
  partition,
  ranked,
  serverLink,
  sqlite,
  syncSchema,
} from "@syncmesh/procedures";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { count } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Elysia } from "elysia";
import { z } from "zod";

import { syncmesh } from "../index.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("server", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;

const procedures = {
  notes: {
    list: query
      .partition(organization)
      .http({ method: "GET", path: "/organizations/{organizationId}/notes" })
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string().min(1) }))
      .output(z.object({ id: z.string() }))
      .http({ method: "POST", path: "/organizations/{organizationId}/notes" })
      .handler(async ({ db, input }) => {
        await db.insert(notes).values({ id: input.id, body: input.body });
        return { id: input.id };
      }),
    count: query
      .partition(organization)
      .output(z.object({ notes: z.number() }))
      .server(),
  },
};
const handlers = {
  notes: {
    count: async ({ db }) => {
      const [held] = await db.select({ n: count() }).from(notes);
      return { notes: held?.n ?? 0 };
    },
  },
} satisfies ServerHandlers<typeof procedures>;

const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const PORT = 4398;
const BASE = `http://localhost:${String(PORT)}`;
const identity = createIdentity(seed(43)).unwrap();

/** The app's sign-in for this test: a header names the member, and no header is nobody. */
const signedIn = (request: Request): Caller | undefined => {
  const account = request.headers.get("x-user");
  return account === null
    ? undefined
    : { account, role: "member", partitions: ["organization:acme"] };
};

const start = async () => {
  const server = await createServer({
    schema,
    procedures,
    handlers,
    identity,
    now: () => T0,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    trust: { issuer: identity.peerId },
    // said once, where the server is made: the mount is told nothing about who is calling
    authenticate: signedIn,
    http: { base: "/api", info: { title: "Notes" } },
    log: () => undefined,
  });
  server.mesh.grants
    .register(
      issueGrant(identity, {
        account: "acct_server",
        device: identity.peerId,
        role: "server",
        // SAFETY: test fixture partition in the documented kind:id form
        partitions: ["organization:acme"] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  const app = new Elysia().use(syncmesh(server)).get("/health", () => ({ ok: true }));
  app.listen({ port: PORT });
  return { server, app };
};
let running: Awaited<ReturnType<typeof start>>;

const call = async (
  method: string,
  path: string,
  user?: string,
  body?: Readonly<Record<string, string>>,
  origin = BASE,
) => {
  const headers = new Headers({ origin });
  if (user !== undefined) headers.set("x-user", user);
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

describe("syncmesh(server): one mount line, and the server says who is calling", () => {
  beforeAll(async () => {
    running = await start();
  });
  afterAll(async () => {
    await running.app.stop();
    await running.server.close();
  });

  test("every `.http` route is a route of the app under the server's base", async () => {
    expect(await call("GET", "/health")).toMatchObject({ status: 200 });
    const added = await call("POST", "/api/organizations/acme/notes", "ada", {
      id: "n1",
      body: "first",
    });
    expect(added).toEqual({ status: 200, body: { id: "n1" } });
    expect(await call("GET", "/api/organizations/acme/notes", "ada")).toEqual({
      status: 200,
      // the body never named the organization: its id was filled in from the path
      body: [{ id: "n1", organizationId: "acme", body: "first" }],
    });
    // nobody is told to sign in, before either body runs; an input the schema refuses is a 400
    expect(await call("GET", "/api/organizations/acme/notes")).toMatchObject({
      status: 401,
      body: { code: "SignedOut" },
    });
    expect(
      await call("POST", "/api/organizations/acme/notes", undefined, { id: "n2", body: "x" }),
    ).toMatchObject({ status: 401, body: { code: "SignedOut" } });
    expect(
      await call("POST", "/api/organizations/acme/notes", "ada", { id: "n3", body: "" }),
    ).toMatchObject({ status: 400, body: { code: "InputInvalid" } });
    // the path names the organization: a member of acme holds no role in another
    expect(
      await call("POST", "/api/organizations/globex/notes", "ada", { id: "g1", body: "x" }),
    ).toMatchObject({ status: 403, body: { code: "NotAllowed" } });
  });

  test("a device's `.server()` call and the OpenAPI document are answered with no route written", async () => {
    const link = serverLink(`${BASE}/sync`, { headers: { "x-user": "ada", origin: BASE } });
    expect((await link("notes.count", { organizationId: "acme" })).unwrap()).toEqual({ notes: 1 });
    // a procedure with a body on the device is not reachable there
    expect(
      await call("POST", "/sync/call/notes.add", "ada", { organizationId: "acme", id: "x" }),
    ).toMatchObject({ status: 404 });
    const document = await call("GET", "/api/openapi.json");
    expect(document).toMatchObject({
      status: 200,
      body: {
        info: { title: "Notes" },
        paths: { "/api/organizations/{organizationId}/notes": { get: {}, post: {} } },
      },
    });
  });

  test("a request another site's page makes is refused before the server reads who it is from", async () => {
    const elsewhere = "https://evil.example";
    const note = { id: "x1", body: "forged" };
    expect(
      await call("POST", "/api/organizations/acme/notes", "ada", note, elsewhere),
    ).toMatchObject({ status: 403, body: { code: "OriginNotAllowed" } });
    expect(
      await call("POST", "/sync/call/notes.count", "ada", { organizationId: "acme" }, elsewhere),
    ).toMatchObject({ status: 403, body: { code: "OriginNotAllowed" } });
    const held = (await call("GET", "/api/organizations/acme/notes", "ada")).body;
    expect(JSON.stringify(held)).not.toContain("forged");
  });
});
