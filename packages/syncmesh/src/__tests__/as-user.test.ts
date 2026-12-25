import type { AuthUser } from "@syncmesh/procedures";
import type { Membership } from "@syncmesh/schema";

import { serverApiAs } from "@syncmesh/procedures/internal";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, personal, ranked, syncSchema } from "syncmesh";
import { createServer } from "syncmesh/server";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { until } from "./fixtures.js";

/**
 * An event names the user it was written for (E2, plan/decisions/D54.md): the rules below say
 * nothing about a server, and are the ones every device judges its writes by.
 */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
  authorName: text().notNull(),
});
const bookmarks = sqliteTable("bookmarks", {
  id: text().primaryKey(),
  userId: text().notNull(),
  url: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user, row, and, eq: same, changesOnly }) => ({
        read: user.role("member"),
        insert: and(
          user.role("member"),
          same(row.authorId, user.id),
          same(row.authorName, user.name),
        ),
        update: and(same(row.authorId, user.id), changesOnly(row.body)),
        delete: user.role("admin"),
      }),
    },
    bookmarks: { table: bookmarks, partition: personal },
  },
});
const { query, mutation } = schema;
const note = z.object({ id: z.string(), body: z.string() });
const procedures = {
  notes: {
    list: query
      .partition(organization)
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    add: mutation
      .partition(organization)
      .input(note)
      .http({ method: "POST", path: "/organizations/{organizationId}/notes" })
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({
          id: input.id,
          body: input.body,
          authorId: user.id,
          authorName: user.name,
        });
      }),
    edit: mutation
      .partition(organization)
      .input(note)
      .handler(async ({ db, input }) => {
        await db.update(notes).set({ body: input.body }).where(eq(notes.id, input.id));
      }),
    remove: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
    // a body only the server runs: one row as the caller, one with the whole database
    seed: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .output(z.object({ role: z.string() }))
      .server(),
  },
  bookmarks: {
    list: query.handler(({ db }) => db.select().from(bookmarks)),
    add: mutation
      .input(z.object({ id: z.string(), url: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(bookmarks).values(input);
      }),
  },
};
const ada = { id: "ada", name: "Ada" };
const bob = { id: "bob", name: "Bob" };
const member = (id: string): Membership => organization.membership(id, "member");
const admin = (id: string): Membership => organization.membership(id, "admin");
const acme = { organizationId: "acme" };
const globex = { organizationId: "globex" };

const start = () =>
  createTestServer({
    schema,
    procedures,
    log: () => undefined,
    handlers: {
      notes: {
        seed: async ({ input, user, db, database }) => {
          await db
            .insert(notes)
            .values({ id: input.id, body: "hers", authorId: user.id, authorName: user.name });
          await database.insert(notes).values({
            id: `${input.id}-welcome`,
            organizationId: "acme",
            body: "from the server",
            authorId: "server",
            authorName: "Notes",
          });
          return { role: user.role };
        },
      },
    },
  });
type Server = Awaited<ReturnType<typeof start>>;
const as = (server: Server, user: AuthUser) => serverApiAs(server.$mesh, procedures, server, user);
/** The user each event of the server's own names, by the key of the row it writes. */
const named = async (mesh: Server["$mesh"], by: string) => {
  const log = (await mesh.engine.eventsSince(new Map())).unwrap();
  return Object.fromEntries(
    log
      .filter(({ event }) => event.peerId === by)
      .map(({ event }) => {
        const [change] = event.changes;
        return [change !== undefined && "key" in change ? change.key : "", event.user];
      }),
  );
};

describe("server.as(user)", () => {
  test("a write is the server's and names them whole, and their devices judge it as theirs", async () => {
    const server = await start();
    const self = server.$mesh.engine.peerId;
    const memberships = [admin("acme"), member("globex")];
    const hers = await createTestDevice(server, { user: ada, memberships });
    const his = await createTestDevice(server, { user: bob, membership: member("acme") });

    const api = as(server, ada);
    const written = (await api.notes.add({ ...acme, id: "n1", body: "by a webhook" })).unwrap();
    expect(written.partition).toEqual(acme);
    expect((await written.accepted({ within: { seconds: 1 } })).isOk()).toBe(true);
    (await api.notes.add({ ...globex, id: "g1", body: "there too" })).unwrap();
    const held = async () => (await his.api.notes.list(acme)).unwrap().data;
    expect(await until(async () => (await held()).length === 1)).toBe(true);
    expect((await held())[0]).toMatchObject({ id: "n1", authorId: "ada", authorName: "Ada" });
    // each device is sent what is its own when its turn comes: hers has both organizations' writes
    const hersToo = async () => (await hers.api.notes.list(globex)).unwrap().data;
    expect(await until(async () => (await hersToo()).length === 1)).toBe(true);
    // the role is the one in the write's own organization
    const claims = { name: "Ada" };
    expect(await named(await hers["~mesh"].opened, self)).toEqual({
      n1: { id: "ada", role: "admin", claims },
      g1: { id: "ada", role: "member", claims },
    });
    expect(his.recovery.list()).toEqual([]);
    // and a row's history says who it was for, not which key signed it
    const [first] = (await server.$mesh.history("notes", "n1")).unwrap();
    expect([first?.by, first?.peerId]).toEqual(["ada", self]);

    // it is hers as if her phone had written it: she may edit it there, and Bob may not
    expect((await hers.api.notes.edit({ ...acme, id: "n1", body: "edited" })).isOk()).toBe(true);
    const refused = await his.api.notes.edit({ ...acme, id: "n1", body: "mine" });
    expect(refused.isErr() && refused.error._tag).toBe("NotAllowed");
    await server.settled();
    expect((await api.notes.list(acme)).unwrap()).toMatchObject({
      data: [{ id: "n1", body: "edited" }],
      answered: "settled",
    });
    for (const each of [hers, his, server]) await each.close();
  });

  test("is refused what the rules refuse them, organization by organization", async () => {
    const server = await start();
    const memberships = [admin("acme"), member("globex")];
    const hers = await createTestDevice(server, { user: ada, memberships });
    const his = await createTestDevice(server, {
      user: bob,
      memberships: [member("acme"), member("globex")],
    });
    for (const about of [acme, globex])
      (await his.api.notes.add({ ...about, id: about.organizationId, body: "Bob's" })).unwrap();
    await server.settled();
    const api = as(server, ada);
    expect((await api.notes.remove.can({ ...acme, id: "acme" })).isOk()).toBe(true);
    (await api.notes.remove({ ...acme, id: "acme" })).unwrap();
    const elsewhere = await api.notes.remove({ ...globex, id: "globex" });
    expect(elsewhere.isErr() && elsewhere.error._tag).toBe("NotAllowed");
    const nowhere = await api.notes.list({ organizationId: "initech" });
    expect(nowhere.isErr() && nowhere.error._tag).toBe("NotAllowed");
    const outside = await api.notes.add({ organizationId: "initech", id: "i1", body: "x" });
    expect(outside.isErr() && outside.error._tag).toBe("NotAllowed");
    for (const each of [hers, his, server]) await each.close();
  });

  test("a membership that ended since, and a user who was revoked, are refused at the next call", async () => {
    const server = await start();
    const hers = await createTestDevice(server, { user: ada, membership: member("acme") });
    const api = as(server, ada);
    const signedIn = [...server["~testing"].members.keys()][0] ?? "";
    const post = (id: string) =>
      server.handler(
        new Request("http://localhost/organizations/acme/notes", {
          method: "POST",
          headers: { authorization: `Bearer ${signedIn}`, "content-type": "application/json" },
          body: JSON.stringify({ id, body: "over http" }),
        }),
      );
    (await api.notes.add({ ...acme, id: "n1", body: "in time" })).unwrap();
    expect((await post("h1")).status).toBe(200);
    expect(Object.keys(await named(server.$mesh, server.$mesh.engine.peerId))).toEqual([
      "n1",
      "h1",
    ]);

    // her session goes on, and nothing told the server that the app ended her membership
    server["~testing"].members.set(signedIn, { user: ada, memberships: [] });
    const late = await api.notes.add({ ...acme, id: "n2", body: "late" });
    expect(late.isErr() && late.error._tag).toBe("NotAllowed");
    expect((await post("h2")).status).toBe(403);
    (await server.access.revoke("ada")).unwrap();
    const revoked = await api.notes.add({ ...acme, id: "n3", body: "later" });
    expect(revoked.isErr() && revoked.error._tag).toBe("SignedOut");
    // answered as nobody, whose session it still is
    expect((await post("h3")).status).toBe(401);
    expect(await server.$mesh.query?.("SELECT id FROM notes ORDER BY id")).toEqual([
      ["h1"],
      ["n1"],
    ]);
    await hers.close();
    await server.close();
  });

  test("what is a person's own is written for that person, and held by nobody else", async () => {
    const server = await start();
    const hers = await createTestDevice(server, { user: ada, membership: member("acme") });
    const his = await createTestDevice(server, { user: bob, membership: member("acme") });
    const added = await as(server, ada).bookmarks.add({ id: "b1", url: "https://example.com" });
    expect(added.isErr() ? added.error.message : "added").toBe("added");
    const own = async () => (await hers.api.bookmarks.list()).unwrap().data;
    expect(await until(async () => (await own()).length === 1)).toBe(true);
    expect(await own()).toEqual([{ id: "b1", userId: "ada", url: "https://example.com" }]);
    expect((await his.api.bookmarks.list()).unwrap().data).toEqual([]);
    for (const each of [hers, his, server]) await each.close();
  });

  test("a schema's vouched fields that do not fit are said, and nothing is written", async () => {
    const server = await start();
    const hers = await createTestDevice(server, { user: ada, membership: member("acme") });
    const written = await as(server, { id: "ada" }).notes.add({ ...acme, id: "n1", body: "x" });
    expect(written.isErr()).toBe(true);
    expect(await server.$mesh.query?.("SELECT id FROM notes")).toEqual([]);
    await hers.close();
    await server.close();
  });

  test("is a member of the server an app builds, typed by what the schema knows of a user", async () => {
    const server = await createServer({
      schema,
      procedures: { notes: { list: procedures.notes.list, add: procedures.notes.add } },
      database: drizzle({ client: new Database(":memory:") }),
      secret: "07".repeat(32),
      auth: { user: () => ada, memberships: () => [member("acme")] },
      log: () => undefined,
    });
    (await server.as(ada).notes.add({ ...acme, id: "n1", body: "hers" })).unwrap();
    // the server itself names nobody, and no rule of the members' binds it
    const [row] = (await server.api.notes.list(acme)).unwrap().data;
    expect(row).toMatchObject({ authorId: "ada", authorName: "Ada" });
    // @ts-expect-error the schema knows a user's name, and this user has none
    const nameless = () => server.as({ id: "ada" });
    expect(nameless).toBeFunction();
    await server.close();
  });
});

describe("a `.server()` body", () => {
  test("writes as its caller through `db`, and as the server through `database`", async () => {
    const server = await start();
    const hers = await createTestDevice(server, { user: ada, membership: member("acme") });
    const seeded = (await hers.api.notes.seed({ ...acme, id: "s1" })).unwrap();
    expect(seeded).toEqual({ role: "member" });
    const held = async () => (await hers.api.notes.list(acme)).unwrap().data.map(({ id }) => id);
    expect(await until(async () => (await held()).length === 2)).toBe(true);
    expect(await named(await hers["~mesh"].opened, server.$mesh.engine.peerId)).toEqual({
      s1: { id: "ada", role: "member", claims: { name: "Ada" } },
      "s1-welcome": undefined,
    });
    expect(hers.recovery.list()).toEqual([]);
    await hers.close();
    await server.close();
  });
});

describe("a device's own write beside one the server made for its user", () => {
  test("an offline edit of it refers to nothing, and the server answers it accepted", async () => {
    const server = await start();
    let online = true;
    const hers = openTestDevice(
      server,
      { user: ada, membership: member("acme") },
      { reachable: () => online },
    );
    const mesh = await hers["~mesh"].opened;
    await hers.auth.refresh();
    (await as(server, ada).notes.add({ ...acme, id: "n1", body: "by a webhook" })).unwrap();
    const body = async () => (await hers.api.notes.list(acme)).unwrap().data[0]?.body;
    expect(await until(async () => (await body()) === "by a webhook")).toBe(true);
    online = false;
    const write = (await hers.api.notes.edit({ ...acme, id: "n1", body: "offline" })).unwrap();
    const log = (await mesh.engine.eventsSince(new Map())).unwrap();
    const own = log.filter(({ event }) => event.peerId === mesh.engine.peerId);
    // what it rests on is the server's own event, which the server cannot lack (D53)
    expect(own.map(({ event }) => [event.basis, event.user])).toEqual([[undefined, undefined]]);
    online = true;
    expect((await write.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    await server.settled();
    expect(await server.$mesh.query?.("SELECT body FROM notes")).toEqual([["offline"]]);
    await hers.close();
    await server.close();
  });
});
