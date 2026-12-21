import type { PostgresHandlerDb, SqliteHandlerDb } from "@syncmesh/drizzle";
import type { SqlDriver } from "@syncmesh/storage";

import { PGlite } from "@electric-sql/pglite";
import { createPlaintextVault } from "@syncmesh/client";
import { pgliteDriver } from "@syncmesh/postgres";
import { syncSchema as earlierSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { linkTransport, loopbackPair } from "@syncmesh/transport";
import { issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { and, eq, gt, sql } from "drizzle-orm";
import { alias, boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { openClient } from "../device/index.js";
import {
  createClient,
  createServer,
  mutation as earlierMutation,
  partition,
  postgres,
  ranked,
  sqlite,
  syncSchema,
} from "../index.js";
import { ACME, GLOBEX, T0, assertType, issuer, member, serverKey, type Equal } from "./fixtures.js";

/**
 * The table as an app declares it: a plain `pgTable`, nothing from syncmesh in it, its columns
 * under the names the database gives them.
 */
const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text("organization_id").notNull(),
  body: text().notNull(),
  authorId: text("author_id").notNull(),
  pinned: boolean().notNull(),
  writtenAt: timestamp("written_at", { withTimezone: true }).notNull(),
});

const organization = partition("organization", { roles: ranked("server", "admin", "member") });

const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user, row, and: both, or, eq: is }) => ({
        read: user.role("member"),
        insert: or(user.role("server"), both(user.role("member"), is(row.authorId, user.id))),
        update: or(user.role("server"), is(row.authorId, user.id)),
        delete: user.role("admin"),
      }),
    },
  },
});
const { query, mutation } = schema;

const written = z.object({ id: z.string(), body: z.string(), pinned: z.boolean(), at: z.number() });
const placed = z.object({ id: z.string(), into: z.string() });

const procedures = {
  notes: {
    list: query
      .partition(organization)
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    pinnedSince: query
      .partition(organization)
      .input(z.object({ since: z.number() }))
      .handler(({ db, input }) =>
        db
          .select({ id: notes.id, writtenAt: notes.writtenAt })
          .from(notes)
          .where(and(eq(notes.pinned, true), gt(notes.writtenAt, new Date(input.since))))
          .orderBy(notes.id),
      ),
    // the table joined to itself: every later note by the author of an earlier one
    laterBySameAuthor: query.partition(organization).handler(({ db }) => {
      const later = alias(notes, "later");
      return db
        .select({ id: notes.id, later: later.id, pinned: later.pinned })
        .from(notes)
        .innerJoin(later, and(eq(later.authorId, notes.authorId), gt(later.id, notes.id)))
        .orderBy(notes.id, later.id);
    }),
    // raw SQL that names a table as text: as the source, and inside what is selected
    rawSource: query
      .partition(organization)
      .handler(({ db }) => db.select({ id: sql<string>`id` }).from(sql`notes`)),
    rawSubquery: query
      .partition(organization)
      .handler(({ db }) =>
        db
          .select({ id: notes.id, everywhere: sql<number>`(select count(*) from notes)` })
          .from(notes),
      ),
    // raw SQL that names no table: an expression over the columns the builder was given
    shouted: query
      .partition(organization)
      .handler(({ db }) => db.select({ body: sql<string>`upper(${notes.body})` }).from(notes)),
    // the body names no organization: `db` fills the column in
    add: mutation
      .partition(organization)
      .input(written)
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({
          id: input.id,
          body: input.body,
          authorId: user.id,
          pinned: input.pinned,
          writtenAt: new Date(input.at),
        });
      }),
    addElsewhere: mutation
      .partition(organization)
      .input(placed)
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({
          id: input.id,
          organizationId: input.into,
          body: "misplaced",
          authorId: user.id,
          pinned: false,
          writtenAt: new Date(0),
        });
      }),
    // past the builder's own check: the value is SQL, so only the database sees what it is
    smuggle: mutation
      .partition(organization)
      .input(placed)
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({
          id: input.id,
          organizationId: sql`${input.into}`,
          body: "smuggled",
          authorId: user.id,
          pinned: false,
          writtenAt: new Date(0),
        });
      }),
    move: mutation
      .partition(organization)
      .input(placed)
      .handler(async ({ db, input }) => {
        await db.update(notes).set({ organizationId: input.into }).where(eq(notes.id, input.id));
      }),
  },
};

/** What an app's own migration creates on its server: the constraints are the database's. */
const MIGRATION = [
  `CREATE TABLE organization (id text PRIMARY KEY)`,
  `INSERT INTO organization (id) VALUES ('${ACME}'), ('${GLOBEX}')`,
  `CREATE TABLE notes (
    id text PRIMARY KEY,
    organization_id text NOT NULL REFERENCES organization (id),
    body text NOT NULL,
    author_id text NOT NULL,
    pinned boolean NOT NULL,
    written_at timestamptz NOT NULL
  )`,
];

/** A database to run on: SQLite, whose tables syncmesh derives, or Postgres with the app's own. */
const databases = {
  sqlite: () => {
    const driver = bunSqliteDriver(":memory:");
    return Promise.resolve({ driver, storage: sqlite({ driver }) });
  },
  postgres: async () => {
    const driver = pgliteDriver(new PGlite());
    for (const statement of MIGRATION) await driver.run(statement);
    return { driver, storage: postgres({ driver }) };
  },
};
type Dialect = keyof typeof databases;

const start = async (dialect: Dialect) => {
  const { driver, storage } = await databases[dialect]();
  const server = await createServer({
    schema,
    procedures,
    identity: serverKey,
    now: () => T0,
    storage,
    trust: { issuer: issuer.peerId, authority: serverKey.peerId },
    log: () => undefined,
  });
  server.mesh.grants
    .register(
      issueGrant(issuer, {
        account: "acct_server",
        device: serverKey.peerId,
        role: "server",
        // SAFETY: test fixture partitions in the documented kind:id form
        partitions: [`organization:${ACME}`, `organization:${GLOBEX}`] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  const as = (name: string, organizationId = ACME) => ({
    caller: member(name, "member", organizationId),
  });
  return { server, driver, as };
};

/** A member's device on one end of a link, its access registered and acme the organization it works in. */
const device = async (account: string, link: ReturnType<typeof loopbackPair>["a"]) => {
  const driver = bunSqliteDriver(":memory:");
  const client = openClient(
    { schema, procedures, storage: sqlite({ driver }), clock: () => T0, log: () => undefined },
    {
      vault: createPlaintextVault(),
      trust: { issuer: issuer.peerId },
      transports: [linkTransport(`loopback:${account}`, () => link)],
      server: serverKey.peerId,
    },
  );
  const mesh = await client["~mesh"].opened;
  const grant = mesh.grants
    .register(
      issueGrant(issuer, {
        account,
        device: mesh.engine.peerId,
        role: "member",
        // SAFETY: test fixture partitions in the documented kind:id form
        partitions: [`organization:${ACME}`] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  mesh.auth.update({ principal: grant, expiresAt: grant.expiresAt });
  client.active.set({ organizationId: ACME });
  return { client, driver };
};

const AT = 1_700_000_000_000;
const note = (id: string, pinned = false, at = AT) => ({ id, body: `body of ${id}`, pinned, at });

/** The table as the database holds it, read with no Drizzle and no syncmesh in between. */
const stored = (driver: SqlDriver) =>
  driver.all(`SELECT id, organization_id, author_id FROM notes ORDER BY id`);

for (const dialect of ["sqlite", "postgres"] as const) {
  describe(`a plain pgTable, on ${dialect}`, () => {
    test("the partition's column is filled on insert, under the names the database gives", async () => {
      const { server, driver, as } = await start(dialect);
      const added = await server.call(
        "notes.add",
        { organizationId: ACME, ...note("n1") },
        as("Ada"),
      );
      expect(added.outcome).toBe("answered");
      expect(await stored(driver)).toEqual([["n1", ACME, "ada"]]);
      await server.close();
    });

    test("a read is limited to the call's partition, and hands back the app's own values", async () => {
      const { server, as } = await start(dialect);
      await server.call("notes.add", { organizationId: ACME, ...note("n1", true) }, as("Ada"));
      await server.call(
        "notes.add",
        { organizationId: GLOBEX, ...note("g1", true) },
        as("Bo", GLOBEX),
      );
      const listed = await server.call("notes.list", { organizationId: ACME }, as("Ada"));
      expect(listed).toEqual({
        outcome: "answered",
        data: [
          {
            id: "n1",
            organizationId: ACME,
            body: "body of n1",
            authorId: "ada",
            pinned: true,
            writtenAt: new Date(AT),
          },
        ],
      });
      // a member of acme alone reads none of globex's rows, whatever id the call names
      const elsewhere = await server.call("notes.list", { organizationId: GLOBEX }, as("Ada"));
      expect(elsewhere).toMatchObject({ outcome: "answered", data: [] });
      await server.close();
    });

    test("a boolean and a date compare the same way in a where", async () => {
      const { server, as } = await start(dialect);
      const [early, late] = [AT, AT + 60_000];
      await server.call(
        "notes.add",
        { organizationId: ACME, ...note("a", true, early) },
        as("Ada"),
      );
      await server.call("notes.add", { organizationId: ACME, ...note("b", true, late) }, as("Ada"));
      await server.call(
        "notes.add",
        { organizationId: ACME, ...note("c", false, late) },
        as("Ada"),
      );
      const since = await server.call(
        "notes.pinnedSince",
        { organizationId: ACME, since: early },
        as("Ada"),
      );
      expect(since).toEqual({
        outcome: "answered",
        data: [{ id: "b", writtenAt: new Date(late) }],
      });
      await server.close();
    });

    test("an alias of the table is its own table in a join: a note beside the same author's later ones", async () => {
      const { server, as } = await start(dialect);
      await server.call("notes.add", { organizationId: ACME, ...note("a") }, as("Ada"));
      await server.call("notes.add", { organizationId: ACME, ...note("b", true) }, as("Ada"));
      await server.call("notes.add", { organizationId: ACME, ...note("c") }, as("Bo"));
      await server.call("notes.add", { organizationId: ACME, ...note("d") }, as("Ada"));
      const joined = await server.call(
        "notes.laterBySameAuthor",
        { organizationId: ACME },
        as("Ada"),
      );
      expect(joined).toEqual({
        outcome: "answered",
        data: [
          { id: "a", later: "b", pinned: true },
          { id: "a", later: "d", pinned: false },
          { id: "b", later: "d", pinned: false },
        ],
      });
      await server.close();
    });

    test("raw SQL cannot read past the call's partition: a table named as text is refused", async () => {
      const { server, as } = await start(dialect);
      await server.call("notes.add", { organizationId: ACME, ...note("n1") }, as("Ada"));
      await server.call("notes.add", { organizationId: GLOBEX, ...note("g1") }, as("Bo", GLOBEX));
      for (const name of ["notes.rawSource", "notes.rawSubquery"]) {
        const read = await server.call(name, { organizationId: ACME }, as("Ada"));
        // never an answer: an answer here held globex's row, or counted it
        expect(read.outcome).toBe("failed");
        expect(read.outcome === "failed" && read.error.message).toContain("raw SQL");
      }
      // an expression that names no table is the builder's own business
      const shouted = await server.call("notes.shouted", { organizationId: ACME }, as("Ada"));
      expect(shouted).toEqual({ outcome: "answered", data: [{ body: "BODY OF N1" }] });
      await server.close();
    });

    test("an insert that names another partition's id is refused", async () => {
      const { server, driver, as } = await start(dialect);
      const named = await server.call(
        "notes.addElsewhere",
        { organizationId: ACME, id: "x1", into: GLOBEX },
        as("Ada"),
      );
      expect(named).toMatchObject({ outcome: "refused", error: { _tag: "NotAllowed" } });
      const smuggled = await server.call(
        "notes.smuggle",
        { organizationId: ACME, id: "x2", into: GLOBEX },
        as("Ada"),
      );
      expect(smuggled).toMatchObject({ outcome: "refused", error: { _tag: "NotAllowed" } });
      // naming the partition the call is about is no other partition
      const same = await server.call(
        "notes.addElsewhere",
        { organizationId: ACME, id: "x3", into: ACME },
        as("Ada"),
      );
      expect(same.outcome).toBe("answered");
      expect(await stored(driver)).toEqual([["x3", ACME, "ada"]]);
      await server.close();
    });

    test("a row cannot be moved by updating the column", async () => {
      const { server, driver, as } = await start(dialect);
      await server.call("notes.add", { organizationId: ACME, ...note("n1") }, as("Ada"));
      const moved = await server.call(
        "notes.move",
        { organizationId: ACME, id: "n1", into: GLOBEX },
        as("Ada"),
      );
      expect(moved).toMatchObject({ outcome: "refused", error: { _tag: "NotAllowed" } });
      expect(await stored(driver)).toEqual([["n1", ACME, "ada"]]);
      await server.close();
    });

    test("it syncs with devices, whose SQLite copy is derived from the same declaration", async () => {
      // each device on a link of its own: the tablet sends to the server, the server to the phone
      const [up, down] = [loopbackPair(), loopbackPair()];
      const phone = await device("cy", down.a);
      const { server, driver, as } = await start(dialect);
      (await server.mesh.transports.add(linkTransport("loopback:tablet", () => up.a))).unwrap();
      (await server.mesh.transports.add(linkTransport("loopback:phone", () => down.b))).unwrap();
      const tablet = await device("ada", up.b);
      const settle = async () => {
        for (let round = 0; round < 16; round += 1) {
          await up.control.flush();
          await down.control.flush();
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      };

      // the tablet writes; what travels names the columns by their own names, and no partition column
      const write = (await tablet.client.api.notes.add(note("d1", true))).unwrap();
      expect(write.changes).toEqual([
        {
          table: "notes",
          kind: "insert",
          key: "d1",
          row: { id: "d1", body: "body of d1", authorId: "ada", pinned: true, writtenAt: AT },
        },
      ]);
      await settle();
      // the server writes for another member, in the same organization
      const byServer = await server.call(
        "notes.add",
        { organizationId: ACME, ...note("s1") },
        as("Bo"),
      );
      expect(byServer.outcome).toBe("answered");
      await settle();

      // the server's table holds the tablet's row, placed and named as its own migration named it
      const both = [
        ["d1", ACME, "ada"],
        ["s1", ACME, "bo"],
      ];
      expect(await stored(driver)).toEqual(both);
      // and the phone's SQLite holds both, in a table derived from the `pgTable`
      expect(await stored(phone.driver)).toEqual(both);
      const read = (await phone.client.api.notes.list()).unwrap();
      expect(read.data).toEqual([
        {
          id: "d1",
          organizationId: ACME,
          body: "body of d1",
          authorId: "ada",
          pinned: true,
          writtenAt: new Date(AT),
        },
        {
          id: "s1",
          organizationId: ACME,
          body: "body of s1",
          authorId: "bo",
          pinned: false,
          writtenAt: new Date(AT),
        },
      ]);
      const since = (await phone.client.api.notes.pinnedSince({ since: AT - 1 })).unwrap();
      expect(since.data).toEqual([{ id: "d1", writtenAt: new Date(AT) }]);
      // the same self-join on the device's SQLite, where the alias is a table of its own too
      (await tablet.client.api.notes.add(note("d2"))).unwrap();
      const joined = (await tablet.client.api.notes.laterBySameAuthor()).unwrap();
      expect(joined.data).toEqual([{ id: "d1", later: "d2", pinned: false }]);
      await tablet.client.close();
      await phone.client.close();
      await server.close();
    });
  });
}

describe("one `db` type for both databases", () => {
  const rooms = sqliteTable("rooms", {
    id: sqliteText().primaryKey(),
    organizationId: sqliteText().notNull(),
    name: sqliteText().notNull(),
  });

  const local = syncSchema({
    tables: {
      rooms: {
        table: rooms,
        partition: organization,
        allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
      },
    },
  });

  test("a body's `db` is Drizzle for the dialect its tables are declared in", () => {
    // the bodies are typed where they are written; nothing here runs them
    mutation.handler(({ db }) => {
      assertType<Equal<typeof db, PostgresHandlerDb<readonly [typeof notes, "organizationId"]>>>();
    });
    local.mutation.handler(({ db }) => {
      assertType<Equal<typeof db, SqliteHandlerDb<readonly [typeof rooms, "organizationId"]>>>();
    });
    query.handler(({ db }) => {
      // a read has the verbs that read, and no other
      assertType<
        Equal<keyof typeof db, "select" | "selectDistinct" | "with" | "$with" | "$count">
      >();
      return db.select().from(notes);
    });
    expect(true).toBe(true);
  });

  test("the partition's column is optional on insert, and nothing else is", () => {
    mutation.handler(async ({ db }) => {
      const row = { id: "n", body: "b", authorId: "a", pinned: false, writtenAt: new Date(0) };
      const bodiless = { id: "n", authorId: "a", pinned: false, writtenAt: new Date(0) };
      const coloured = { ...row, colour: "red" };
      await db.insert(notes).values(row);
      await db.insert(notes).values([row, { ...row, organizationId: ACME }]);
      // @ts-expect-error `body` is the app's to give
      await db.insert(notes).values(bodiless);
      // @ts-expect-error a table of another dialect is not this schema's
      await db.insert(rooms).values({ id: "r", name: "n" });
      // @ts-expect-error a statement of one database's own dialect is not in a body both run
      await db.execute(sql`select 1`);
      return coloured;
    });
    local.mutation.handler(async ({ db }) => {
      await db.insert(rooms).values({ id: "r", name: "n" });
      // @ts-expect-error `name` is the app's to give
      await db.insert(rooms).values({ id: "r" });
    });
    expect(true).toBe(true);
  });
});

describe("a table declared the earlier way behaves as it did", () => {
  const workspace = partition("workspace", { roles: ranked("member") });
  const earlier = earlierSchema({
    tables: {
      jobs: {
        columns: { id: t.text().primaryKey(), title: t.text() },
        partition: workspace,
        allow: ({ role }) => ({ $default: role("member") }),
      },
    },
  });
  const jobs = sqliteTable("jobs", {
    id: sqliteText().primaryKey(),
    title: sqliteText().notNull(),
  });
  const earlierProcedures = {
    jobs: {
      add: earlierMutation
        .input(z.object({ workspaceId: z.string(), id: z.string(), title: z.string() }))
        .handler(async ({ db, input }) => {
          await db.insert(jobs).values({ id: input.id, title: input.title });
          return input;
        }),
    },
  };

  for (const dialect of ["sqlite", "postgres"] as const) {
    test(`the hidden column holds the whole key, on ${dialect}`, async () => {
      const { driver, storage } = await databases[dialect]();
      const client = createClient({
        schema: earlier,
        procedures: earlierProcedures,
        identity: serverKey,
        storage,
      });
      await client.$ready;
      (await client.jobs.add({ workspaceId: "w1", id: "j1", title: "first" }).committed).unwrap();
      expect(await driver.all(`SELECT id, title, _partition FROM jobs`)).toEqual([
        ["j1", "first", "workspace:w1"],
      ]);
      await client.$close();
    });
  }
});
