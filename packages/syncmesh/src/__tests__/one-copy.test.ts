import { openStores } from "@syncmesh/storage";
import { CRASH_AUTHOR, entry } from "@syncmesh/storage/driver-tests";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle as overPostgres } from "drizzle-orm/bun-sql";
import { drizzle as overSqlite } from "drizzle-orm/bun-sqlite";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createServer } from "syncmesh/server";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { resolveDatabase } from "../database.js";
import { openTestDevice } from "../test-device.js";
import { organization, procedures, schema, until } from "./fixtures.js";

/**
 * A server whose database is its only store (plan/api-redesign.md, 15.1), as an app meets it:
 * `createServer({ database })` over Postgres and over SQLite, and what a device observes of a
 * write the server takes, and of one it refuses.
 */
const SECRET = "09".repeat(32);
const ada = { id: "ada", name: "Ada" };
const bob = { id: "bob", name: "Bob" };
const auth = {
  user: () => ({ id: "ada", name: "Ada" }),
  memberships: () => [organization.membership("acme", "member")],
};
const quiet = () => undefined;

const plainNotes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const plainOrganization = partition("organization", { roles: ranked("server", "member") });
/** Nothing is said to be known about a user beside an id and a role, so the server itself is one. */
const plain = syncSchema({
  tables: {
    notes: {
      table: plainNotes,
      partition: plainOrganization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const plainProcedures = {
  notes: {
    add: plain.mutation
      .partition(plainOrganization)
      .input(z.object({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input, user }) => {
        await db.insert(plainNotes).values({ id: input.id, body: input.body, authorId: user.id });
      }),
  },
};
const plainAuth = {
  user: () => ({ id: "ada" }),
  memberships: () => [plainOrganization.membership("acme", "member")],
};

describe("createServer({ database }) on SQLite", () => {
  test("the server's log, rows and kept answers are tables of the app's own database", async () => {
    const client = new Database(":memory:");
    const server = await createServer({
      schema: plain,
      procedures: plainProcedures,
      database: overSqlite({ client }),
      auth: plainAuth,
      secret: SECRET,
      log: quiet,
    });
    const about = { organizationId: "acme" };
    // the server works as itself: an insert the schema lets its own role make
    const written = await server.api.notes.add({ ...about, id: "n1", body: "from the server" });
    expect(written.isErr() ? written.error.message : "written").toBe("written");
    const events = client
      .query("SELECT room, arrival, sig IS NOT NULL FROM syncmesh_events WHERE local = 0")
      .values();
    // by room, numbered as it arrived, and signed as it was written
    expect(events).toEqual([["organization:acme", 1, 1]]);
    expect(
      client.query("SELECT partition FROM syncmesh_state_rows WHERE tbl = 'notes'").values(),
    ).toEqual([["organization:acme"]]);
    expect(client.query("SELECT body FROM notes").values()).toEqual([["from the server"]]);
    const tables = client
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .values()
      .map(([name]) => String(name));
    expect(tables).toContain("syncmesh_answers");
    expect(tables).toContain("syncmesh_room_authors");
    await server.close();
    // the database is the app's: closing the server does not close it
    expect(client.query("SELECT COUNT(*) FROM notes").values()).toEqual([[1]]);
    client.close();
  });

  test("a database that holds a log in the earlier layout is refused at start, in a sentence", async () => {
    const client = new Database(":memory:");
    const database = overSqlite({ client });
    const old = (await openStores(await resolveDatabase(database))).unwrap();
    (await old.events.append(entry(CRASH_AUTHOR, 1, 10))).unwrap();
    const started = createServer({
      schema,
      procedures,
      database,
      auth,
      secret: SECRET,
      log: quiet,
    });
    expect(started).rejects.toThrow(/written before the server kept one copy/);
    await started.catch(quiet);
    client.close();
  });

  test("a database over a client this build has no driver for is said, not guessed at", () => {
    const started = createServer({
      schema,
      procedures,
      database: { $client: { query: () => [] } },
      auth,
      secret: SECRET,
      log: quiet,
    });
    expect(started).rejects.toThrow(
      /`database` is a Drizzle database over a client this build knows/,
    );
  });
});

const url = process.env["SYNCMESH_PG_URL"] ?? "";

describe.if(url !== "")("createServer({ database }) on Postgres", () => {
  test("the server's only store is the app's Postgres, through the Drizzle database it has", async () => {
    const name = `syncmesh_one_copy_${Date.now().toString(36)}`;
    const admin = new SQL(url);
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const at = new URL(url);
    at.pathname = `/${name}`;
    const sql = new SQL(at.toString());
    const notes = pgTable("notes", {
      id: pgText().primaryKey(),
      organizationId: pgText().notNull(),
      body: pgText().notNull(),
      authorId: pgText().notNull(),
    });
    const org = partition("organization", { roles: ranked("server", "member") });
    const pgSchema = syncSchema({
      tables: {
        notes: {
          table: notes,
          partition: org,
          allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
        },
      },
    });
    const pgProcedures = {
      notes: {
        add: pgSchema.mutation
          .partition(org)
          .input(z.object({ id: z.string(), body: z.string() }))
          .handler(async ({ db, input, user }) => {
            await db.insert(notes).values({ id: input.id, body: input.body, authorId: user.id });
          }),
      },
    };
    const server = await createServer({
      schema: pgSchema,
      procedures: pgProcedures,
      database: overPostgres({ client: sql }),
      auth: { user: () => ({ id: "ada" }), memberships: () => [org.membership("acme", "member")] },
      secret: SECRET,
      log: quiet,
    });
    const written = await server.api.notes.add({ organizationId: "acme", id: "n1", body: "pg" });
    expect(written.isErr() ? written.error.message : "written").toBe("written");
    const events =
      await sql`select room, arrival, sig is not null as signed from syncmesh.events where local = 0`;
    expect([...events]).toMatchObject([{ room: "organization:acme", signed: true }]);
    const kept = await sql`select partition from syncmesh.state_rows where tbl = 'notes'`;
    expect([...kept]).toMatchObject([{ partition: "organization:acme" }]);
    expect([...(await sql`select body from notes`)]).toMatchObject([{ body: "pg" }]);
    expect([
      ...(await sql`select to_regclass('public.syncmesh_answers') is not null as there`),
    ]).toMatchObject([{ there: true }]);
    await server.close();
    // the pool is the app's, and still open
    expect([...(await sql`select 1 as one`)]).toMatchObject([{ one: 1 }]);
    await sql.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.close();
  }, 60_000);
});

describe("what a device observes of a write, on a server that keeps one copy", () => {
  test("a write the server takes reads accepted; one it refuses is not stored, not sent on, and is corrected", async () => {
    const server = await createTestServer({ schema, procedures, log: quiet });
    const hers = await createTestDevice(server, {
      user: ada,
      membership: organization.membership("acme", "member"),
    });
    let reachable = true;
    const his = openTestDevice(
      server,
      { user: bob, membership: organization.membership("acme", "admin") },
      { reachable: () => reachable },
    );
    const mesh = await his["~mesh"].opened;
    await his.auth.refresh();
    await mesh.settled();

    const about = { organizationId: "acme" };
    const kept = (await hers.api.notes.add({ ...about, id: "n1", body: "Ada's" })).unwrap();
    expect((await kept.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    expect(kept.status().server).toBe("accepted");
    const held = async (device: typeof hers) =>
      (await device.api.notes.list(about)).unwrap().data.map((note) => note.id);
    expect(await until(async () => (await held(his)).length === 1)).toBe(true);

    // Bob's device goes out of reach, and while it is away he stops being an admin: it still
    // holds the access that says he is one
    reachable = false;
    const room = await server.custody?.acquire("organization:acme");
    room?.room.reentitle([mesh.engine.peerId]);
    room?.release();
    for (const [token, each] of server["~testing"].members)
      if (each.user.id === "bob")
        server["~testing"].members.set(token, {
          user: bob,
          membership: organization.membership("acme", "member"),
        });
    await server.access.refresh("bob");
    const removed = (await his.api.notes.remove({ ...about, id: "n1" })).unwrap();
    expect(await held(his)).toEqual([]);
    expect(removed.status().server).toBe("not-reached");

    // back in reach: his device sends the delete, and the server, who knows better, refuses it
    reachable = true;
    // what his device observes: the server's correction of the write, with the verdict as its reason
    expect(await until(() => removed.status().server === "corrected")).toBe(true);
    expect(removed.status().reason?.tag).toBe("PolicyDenied");
    // it is no row of the server's log, and Ada's device is never sent it
    const bobs = mesh.engine.peerId;
    expect(
      await server.$mesh.query?.(`select count(*) from syncmesh.events where peer = '${bobs}'`),
    ).toEqual([[0]]);
    expect(await held(hers)).toEqual(["n1"]);
    // and the server takes the change back out on Bob's own device
    expect(await until(async () => (await held(his)).length === 1)).toBe(true);

    // Until the server can hand out a blank for a write it refused for good (15.0, the other
    // half of this step), the refused write stays a hole in Bob's run: the server stores his next
    // write, his device never reads `accepted` for it (H2, as before), and another device is
    // sent it and holds it back behind the hole.
    const next = (await his.api.notes.add({ ...about, id: "n2", body: "Bob's next" })).unwrap();
    const theirs = `select count(*) from syncmesh.events where peer = '${bobs}'`;
    expect(await until(async () => String(await server.$mesh.query?.(theirs)) === "1")).toBe(true);
    expect((await next.accepted({ within: { seconds: 1 } })).isErr()).toBe(true);
    expect(next.status().server).toBe("not-reached");
    expect(await held(hers)).toEqual(["n1"]);
    await hers.close();
    await his.close();
    await server.close();
  });
});
