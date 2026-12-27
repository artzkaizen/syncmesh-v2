import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, personal, ranked, syncSchema } from "syncmesh";
import { connectServer, createServer } from "syncmesh/server";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTokens } from "../remote/tokens.js";
import { until } from "./fixtures.js";

/** The rows an app already has, the ones it writes itself, and what is one person's (15.5, 15.6). */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const invoices = sqliteTable("invoices", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  net: integer().notNull(),
});
const visits = sqliteTable("visits", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  at: integer({ mode: "timestamp_ms" }).notNull(),
  seen: integer().notNull(),
});
const drafts = sqliteTable("drafts", {
  id: text().primaryKey(),
  userId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });

const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
      check: ({ row, gt, length }) => gt(length(row.body), 0),
      userData: ({ row, subject, eq }) => ({ where: eq(row.authorId, subject.id) }),
    },
    // the app's own code goes on writing this one with SQL; devices read it
    visits: {
      table: visits,
      partition: organization,
      merge: { seen: "counter" },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
    invoices: {
      table: invoices,
      partition: organization,
      writes: "server",
      allow: ({ user }) => ({ read: user.role("member") }),
    },
    drafts: { table: drafts, partition: personal },
  },
});
const { query, mutation } = schema;
const procedures = {
  notes: {
    list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({ id: input.id, body: input.body, authorId: user.id });
      }),
  },
  visits: query.partition(organization).handler(({ db }) => db.select().from(visits)),
  invoices: {
    list: query.partition(organization).handler(({ db }) => db.select().from(invoices)),
    raise: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(invoices).values({ id: input.id, net: 1 });
      }),
  },
  drafts: {
    add: mutation.input(z.object({ id: z.string() })).handler(async ({ db, input }) => {
      await db.insert(drafts).values({ id: input.id, body: "mine" });
    }),
  },
};
const acme = { organizationId: "acme" };
const ada = { user: { id: "ada" }, membership: organization.membership("acme", "member") };

/** A database an app has been running on, with its own tables in it and rows in those. */
const lived = () => {
  const file = new Database(":memory:");
  file.run(
    "CREATE TABLE notes (id TEXT PRIMARY KEY, organizationId TEXT, body TEXT NOT NULL, authorId TEXT NOT NULL)",
  );
  file.run(
    "CREATE TABLE invoices (id TEXT PRIMARY KEY, organizationId TEXT, net INTEGER NOT NULL)",
  );
  file.run("CREATE TABLE drafts (id TEXT PRIMARY KEY, userId TEXT, body TEXT NOT NULL)");
  for (let at = 0; at < 1200; at += 1)
    file.run("INSERT INTO notes VALUES (?, ?, ?, ?)", [
      `old-${String(at)}`,
      at % 2 === 0 ? "acme" : "globex",
      // written before the table said a note is never empty
      at === 0 ? "" : `note ${String(at)}`,
      "ada",
    ]);
  file.run("INSERT INTO notes VALUES ('lost', NULL, 'nowhere', 'ada')");
  return file;
};
const open = (file: Database, said: string[] = []) =>
  createServer({
    schema,
    procedures,
    database: drizzle({ client: file }),
    auth: {
      user: () => ({ id: "ada" }),
      memberships: () => [organization.membership("acme", "member")],
    },
    log: (entry) => void said.push(entry.message),
  });

describe("rows that were there before", () => {
  test("are taken in at the first start, each once, and one in no organization is said", async () => {
    const file = lived();
    const said: string[] = [];
    const server = await open(file, said);
    const listed = (await server.api.notes.list(acme)).unwrap().data;
    expect(listed).toHaveLength(600);
    // one that breaks a check written since is taken in as it stands
    expect(listed.find((note) => note.id === "old-0")?.body).toBe("");
    expect(said.some((each) => each.includes("1 row(s) name no partition"))).toBe(true);
    // a write to an old row keeps the rest of it
    const events = () => file.query("SELECT COUNT(*) AS n FROM syncmesh_events").get();
    const before = events();
    await server.close();
    const again = await open(file);
    expect(events()).toEqual(before);
    expect((await again.api.notes.list({ organizationId: "globex" })).unwrap().data).toHaveLength(
      600,
    );
    await again.close();
  });
});

describe("a table only the server writes", () => {
  test("takes the app's own SQL, and refuses a device", async () => {
    const file = lived();
    const server = await open(file);
    file.run("INSERT INTO invoices VALUES ('i1', 'acme', 100)");
    file.run("UPDATE invoices SET net = 250 WHERE id = 'i1'");
    const signed = () =>
      file.query("SELECT COUNT(*) AS n FROM syncmesh_state_rows WHERE tbl = 'invoices'").get();
    expect(await until(() => JSON.stringify(signed()) === JSON.stringify({ n: 1 }))).toBe(true);
    expect((await server.api.invoices.list(acme)).unwrap().data).toEqual([
      { id: "i1", organizationId: "acme", net: 250 },
    ]);
    const refused = await server.as({ id: "ada" }).invoices.raise({ ...acme, id: "i2" });
    expect(refused.isErr() && refused.error._tag).toBe("NotAllowed");
    // a table devices write takes no SQL of anybody else's
    expect(() => file.run("UPDATE notes SET body = 'x' WHERE id = 'old-2'")).toThrow();
    await server.close();
  });
});

describe("server.import", () => {
  test("writes a file's rows for every device, updates what differs, and names a row that does not fit", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const phone = await createTestDevice(server, ada);
    const rows = Array.from({ length: 1500 }, (_each, at) => ({
      id: `n${String(at)}`,
      organizationId: at < 1000 ? "acme" : "globex",
      body: `imported ${String(at)}`,
      authorId: "file",
    }));
    const first = (await server.import(notes, rows)).unwrap();
    expect(first).toMatchObject({ rows: 1500, skipped: [] });
    expect(first.partitions.toSorted()).toEqual(["organization:acme", "organization:globex"]);
    const count = async () => (await phone.api.notes.list(acme)).unwrap().data.length;
    expect(await until(async () => (await count()) === 1000)).toBe(true);

    // the same file again changes nothing, and one changed row is one update
    const [changed = rows[0], ...others] = rows;
    expect((await server.import(notes, rows)).unwrap().events).toBe(0);
    const again = await server.import(notes, [{ ...changed!, body: "edited" }, ...others]);
    expect(again.unwrap().events).toBe(1);

    const odd = [
      { id: "good", organizationId: "acme", body: "fine", authorId: "file" },
      { id: "empty", organizationId: "acme", body: "", authorId: "file" },
    ];
    const stopped = await server.import(notes, odd);
    expect(stopped.isErr() && stopped.error).toMatchObject({ _tag: "ImportError", key: "empty" });
    const skipping = (await server.import(notes, odd, { onError: "skip" })).unwrap();
    expect(skipping).toMatchObject({ rows: 1, skipped: [{ key: "empty" }] });
    await server.close();
  });
});

describe("an import of rows whose columns are not stored as they are read", () => {
  test("a date goes in as a time, and a counter as the total the file says", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const row = {
      id: "v1",
      organizationId: "acme",
      at: new Date("2026-12-01T09:00:00Z"),
      seen: 12,
    };
    expect((await server.import(visits, [row])).unwrap().events).toBe(1);
    const read = async () => (await server.api.visits(acme)).unwrap().data;
    expect(await read()).toEqual([row]);
    expect((await server.import(visits, [row])).unwrap().events).toBe(0);
    // the file wins, down as well as up
    expect((await server.import(visits, [{ ...row, seen: 9 }])).unwrap().events).toBe(1);
    expect(await read()).toEqual([{ ...row, seen: 9 }]);
    await server.close();
  });
});

describe("what is one person's", () => {
  test("server.export finds it by what each table says, and their personal rows", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const phone = await createTestDevice(server, ada);
    (await phone.api.notes.add({ ...acme, id: "hers", body: "hello" })).unwrap();
    (await phone.api.drafts.add({ id: "d1" })).unwrap();
    await server.import(notes, [{ id: "his", organizationId: "acme", body: "x", authorId: "bob" }]);
    await server.settled();
    const found = (await server.export({ user: "ada" })).unwrap();
    expect(Object.keys(found).toSorted()).toEqual(["drafts", "notes"]);
    expect(found["notes"]?.map((each) => each.key)).toEqual(["hers"]);
    const whole = (await server.export({ partition: organization.withId("acme") })).unwrap();
    expect(whole["notes"]?.map((each) => each.key).toSorted()).toEqual(["hers", "his"]);
    expect(whole["drafts"]).toBeUndefined();
    await server.close();
  });

  test("a device is listed, and forgotten", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const phone = await createTestDevice(server, ada);
    const [held, ...others] = (await server.devices.list({ user: "ada" })).unwrap();
    expect(others).toEqual([]);
    expect(held).toMatchObject({
      user: "ada",
      partitions: expect.arrayContaining(["organization:acme"]),
    });
    (await server.devices.forget(held!.device)).unwrap();
    expect((await server.devices.list()).unwrap()).toEqual([]);
    expect(await until(() => phone.status.get().state !== "up-to-date")).toBe(true);
    await server.close();
  });
});

describe("a script with a token", () => {
  test("asks the running server for what its token was made for, and nothing else", async () => {
    const file = lived();
    const app = await open(file);
    const host = Bun.serve({ port: 0, fetch: (request) => app.handler(request) });
    const url = `http://localhost:${String(host.port)}/sync`;
    const { resolveDatabase } = await import("../database.js");
    const tokens = openTokens(await resolveDatabase(drizzle({ client: file })));
    const made = await tokens.make("nightly", ["rows"], "2026-12-23T00:00:00Z");
    const script = connectServer({ url, token: made.token, schema });
    const row = { id: "s1", organizationId: "acme", body: "by script", authorId: "job" };
    expect((await script.import(notes, [row], { job: "nightly" })).unwrap().rows).toBe(1);
    const status = await script.status();
    expect(status.isErr() && status.error.message).toBe("this token was not made for status");
    expect((await connectServer({ url, token: "smt_wrong", schema }).status()).isErr()).toBe(true);
    // the token itself is nowhere in the database
    expect(JSON.stringify(file.query("SELECT * FROM syncmesh_tokens").all())).not.toContain(
      made.token,
    );
    expect(await tokens.revoke(made.id)).toBe(true);
    expect((await script.import(notes, [row])).isErr()).toBe(true);
    await host.stop(true);
    await app.close();
  });
});
