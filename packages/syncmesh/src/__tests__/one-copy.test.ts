import { relayTransport } from "@syncmesh/relay";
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
const plainOrganization = partition("organization", { roles: ranked("member") });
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
    // the server works as itself: its own write names no user, and no rule of the members' binds it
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

  test("a transport of the server's own is refused at start, in a sentence", async () => {
    const client = new Database(":memory:");
    const started = createServer({
      schema: plain,
      procedures: plainProcedures,
      database: overSqlite({ client }),
      auth: plainAuth,
      secret: SECRET,
      log: quiet,
      // a link of its own to a device: a LAN, a radio, another relay
      transports: [relayTransport({ dial: () => Promise.reject(new Error("never dialled")) })],
    });
    expect(started).rejects.toThrow(
      /takes no `transports`: its devices reach it through its own rooms/,
    );
    await started.catch(quiet);
    // refused before anything opened: the database holds no table of the server's
    expect(
      client.query("SELECT name FROM sqlite_master WHERE name LIKE 'syncmesh%'").values(),
    ).toEqual([]);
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
    const org = partition("organization", { roles: ranked("member") });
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
  test("a write the server takes reads accepted; one it refuses reads refused, is blanked and taken back out, and the next is accepted", async () => {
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
    // said after the commit: by the time it reads so, the row is in the server's own table
    expect(await server.$mesh.query?.("SELECT id, body FROM notes")).toEqual([["n1", "Ada's"]]);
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
    // what his device observes: the server's signed answer, with the rule's refusal as its reason
    expect(await until(() => removed.status().server === "refused")).toBe(true);
    expect(removed.status().reason?.tag).toBe("NotAllowed");
    expect((await removed.accepted({ within: { seconds: 1 } })).isErr()).toBe(true);
    // in the server's log the write is a blank under the server's own signature, never the event
    const bobs = mesh.engine.peerId;
    const blanks = `select count(*) from syncmesh.blanks where peer = '${bobs}'`;
    expect(await server.$mesh.query?.(blanks)).toEqual([[1]]);
    expect(await held(hers)).toEqual(["n1"]);
    // and the change is taken back out on Bob's own device: the blank displaces his write, and
    // the row as the server holds it comes with it
    expect(await until(async () => (await held(his)).length === 1)).toBe(true);
    // the refused write stays in his list with the row it wrote, until the app dismisses it
    const listed = (await his.writes.refused()).unwrap();
    expect(listed.map((write) => write.id)).toEqual([removed.id]);
    expect(
      await until(async () => {
        const [entry] = (await his.writes.refused()).unwrap();
        return (
          entry?.changes.some((change) => change.kind === "delete" && change.key === "n1") === true
        );
      }),
    ).toBe(true);

    // the blank counts as held: the same device's next write is judged, stored and accepted, and
    // another device is sent it past the blank (H2)
    const next = (await his.api.notes.add({ ...about, id: "n2", body: "Bob's next" })).unwrap();
    expect((await next.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    expect(next.status().server).toBe("accepted");
    expect(await until(async () => (await held(hers)).length === 2)).toBe(true);
    const [refused] = (await his.writes.refused()).unwrap();
    expect(refused?.input).toEqual({ ...about, id: "n1" });
    // made again while he still may not: his own device says so, and the entry stays
    const early = await refused?.resubmit();
    expect(early?.isErr() === true && early.error._tag).toBe("NotAllowed");
    expect((await his.writes.refused()).unwrap()).toHaveLength(1);
    // an accepted write keeps no input, and is no write to make again
    const accepted = (await his.writes.get(next.id)).unwrap();
    expect(accepted?.input).toBeUndefined();
    const twice = await accepted?.resubmit();
    expect(twice?.isErr() === true && twice.error._tag).toBe("NothingWritten");
    // he is an admin again: the same write, made again from the list, is taken
    for (const [token, each] of server["~testing"].members)
      if (each.user.id === "bob")
        server["~testing"].members.set(token, {
          user: bob,
          membership: organization.membership("acme", "admin"),
        });
    await server.access.refresh("bob");
    await his.auth.refresh();
    let again = await refused?.resubmit();
    expect(
      await until(async () => {
        if (again?.isOk() !== true) again = await refused?.resubmit();
        return again?.isOk() === true;
      }),
    ).toBe(true);
    expect((await his.writes.refused()).unwrap()).toEqual([]);
    expect(await until(async () => (await held(hers)).join() === "n2")).toBe(true);
    await hers.close();
    await his.close();
    await server.close();
  });
});
