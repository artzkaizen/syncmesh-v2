import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle as overPostgres } from "drizzle-orm/bun-sql";
import { drizzle as overSqlite } from "drizzle-orm/bun-sqlite";
import {
  integer as pgInteger,
  pgTable,
  primaryKey as pgKey,
  text as pgText,
} from "drizzle-orm/pg-core";
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createServer } from "syncmesh/server";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

/**
 * Tables as an app already has them (plan/api-redesign.md, 15.6): one whose rows name no
 * organization, because the invoice they are of does, and one whose key is of two columns.
 */
const organization = partition("organization", { roles: ranked("admin", "member") });
const invoices = sqliteTable("invoices", {
  id: text().primaryKey(),
  organizationId: text("organization_id").notNull(),
});
const lines = sqliteTable("lines", {
  id: integer().primaryKey(),
  invoiceId: text("invoice_id")
    .notNull()
    .references(() => invoices.id),
  what: text().notNull(),
});
const payments = sqliteTable(
  "payments",
  {
    invoiceId: text("invoice_id").notNull(),
    attempt: integer().notNull(),
    cents: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.invoiceId, table.attempt] })],
);
/** Numbered per organization, so its key holds the organization's id too. */
const receipts = sqliteTable(
  "receipts",
  {
    organizationId: text("organization_id").notNull(),
    number: integer().notNull(),
    note: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.number] })],
);
const schema = syncSchema({
  tables: {
    invoices: {
      table: invoices,
      partition: organization,
      writes: "server",
      allow: ({ user }) => ({ read: user.role("member") }),
    },
    lines: {
      table: lines,
      partition: organization.through(invoices, lines.invoiceId),
      writes: "server",
      allow: ({ user }) => ({ read: user.role("member") }),
    },
    payments: {
      table: payments,
      partition: organization.through(invoices, payments.invoiceId),
      writes: "server",
      allow: ({ user }) => ({ read: user.role("member") }),
    },
    receipts: {
      table: receipts,
      partition: organization,
      writes: "server",
      allow: ({ user }) => ({ read: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;
const reads = {
  lines: query
    .partition(organization)
    .handler(({ db }) => db.select().from(lines).orderBy(lines.id)),
  payments: query.partition(organization).handler(({ db }) => db.select().from(payments)),
  receipts: query.partition(organization).handler(({ db }) => db.select().from(receipts)),
};
const procedures = {
  ...reads,
  bill: mutation
    .partition(organization)
    .input(z.object({ invoice: z.string(), line: z.number() }))
    .handler(async ({ db, input }) => {
      await db.insert(invoices).values({ id: input.invoice }).onConflictDoNothing();
      await db.insert(lines).values({ id: input.line, invoiceId: input.invoice, what: "work" });
    }),
  rename: mutation
    .partition(organization)
    .input(z.object({ what: z.string() }))
    // it names no row: what it reaches is the organization's own
    .handler(async ({ db, input }) => {
      await db.update(lines).set({ what: input.what });
    }),
};
const acme = { organizationId: "acme" };
const globex = { organizationId: "globex" };
const auth = {
  user: () => ({ id: "ada" }),
  memberships: () => [
    organization.membership("acme", "member"),
    organization.membership("globex", "member"),
  ],
};

describe("rows placed by the rows they point at, on a device", () => {
  test("each organization's devices hold its own, and a write reaches no other's", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const member = (id: string) => ({
      user: { id: "ada" },
      membership: organization.membership(id, "member"),
    });
    const phone = await createTestDevice(server, member("acme"));
    const other = await createTestDevice(server, member("globex"));
    (await server.api.bill({ ...acme, invoice: "i1", line: 1 })).unwrap();
    (await server.api.bill({ ...globex, invoice: "i2", line: 2 })).unwrap();
    const held = async (device: typeof phone, about: typeof acme) =>
      (await device.api.lines(about)).unwrap().data.map(({ id, what }) => `${id} ${what}`);
    expect(await until(async () => (await held(phone, acme)).join() === "1 work")).toBe(true);
    expect(await until(async () => (await held(other, globex)).join() === "2 work")).toBe(true);

    (await server.api.rename({ ...acme, what: "design" })).unwrap();
    expect(await until(async () => (await held(phone, acme)).join() === "1 design")).toBe(true);
    expect((await server.api.lines(globex)).unwrap().data[0]?.what).toBe("work");

    // a file's lines name no organization either, and one of no invoice says so
    const file = [
      { id: 3, invoiceId: "i1", what: "imported" },
      { id: 4, invoiceId: "gone", what: "lost" },
    ];
    const imported = (await server.import(lines, file, { onError: "skip" })).unwrap();
    expect(imported).toMatchObject({ rows: 1, partitions: ["organization:acme"] });
    expect(imported.skipped[0]?.message).toContain("names no row of invoices");
    expect(await until(async () => (await held(phone, acme)).length === 2)).toBe(true);
    await phone.close();
    await other.close();
    await server.close();
  });

  test("a key of two columns: imported, changed, watched and erased as one row", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const phone = await createTestDevice(server, {
      user: { id: "ada" },
      membership: organization.membership("acme", "member"),
    });
    const seen: string[] = [];
    server.watch(payments, ({ kind, row }) => {
      seen.push(`${kind} ${row?.invoiceId ?? ""} ${String(row?.attempt)}`);
    });
    (await server.import(invoices, [{ id: "a/b", ...acme }])).unwrap();
    const file = [
      { invoiceId: "a/b", attempt: 1, cents: 100 },
      { invoiceId: "a/b", attempt: 2, cents: 200 },
    ];
    expect((await server.import(payments, file)).unwrap()).toMatchObject({ rows: 2 });
    const cents = async () =>
      (await phone.api.payments(acme)).unwrap().data.map((each) => each.cents);
    expect(await until(async () => (await cents()).toSorted().join() === "100,200")).toBe(true);
    const [first, second] = file;
    const again = [{ ...first!, cents: 150 }, second!];
    expect((await server.import(payments, again)).unwrap().events).toBe(1);
    expect(await until(async () => (await cents()).toSorted().join() === "150,200")).toBe(true);
    expect(await until(() => seen.includes("insert a/b 2"))).toBe(true);

    const gone = { rows: { table: payments, where: eq(payments.attempt, 2) } };
    expect((await server.erase(gone, { after: { seconds: 0 } })).unwrap()).toMatchObject({
      state: "done",
      rows: 1,
    });
    expect(await until(async () => (await cents()).join() === "150")).toBe(true);

    // one number in two organizations is two rows
    const numbered = [
      { ...acme, number: 1, note: "acme's" },
      { ...globex, number: 1, note: "globex's" },
    ];
    expect((await server.import(receipts, numbered)).unwrap()).toMatchObject({ rows: 2 });
    const notes = async () => (await phone.api.receipts(acme)).unwrap().data.map((r) => r.note);
    expect(await until(async () => (await notes()).join() === "acme's")).toBe(true);
    await phone.close();
    await server.close();
  });
});

describe("the same tables written with the app's own SQL", () => {
  const DDL = [
    "CREATE TABLE invoices (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL)",
    "CREATE TABLE lines (id INTEGER PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id), what TEXT NOT NULL)",
    "CREATE TABLE payments (invoice_id TEXT NOT NULL, attempt INTEGER NOT NULL, cents INTEGER NOT NULL, PRIMARY KEY (invoice_id, attempt))",
    "CREATE TABLE receipts (organization_id TEXT NOT NULL, number INTEGER NOT NULL, note TEXT NOT NULL, PRIMARY KEY (organization_id, number))",
  ];
  const BEFORE = [
    "INSERT INTO invoices VALUES ('i1', 'acme'), ('i2', 'globex')",
    "INSERT INTO lines VALUES (1, 'i1', 'old'), (2, 'i2', 'old')",
    "INSERT INTO payments VALUES ('i1', 1, 100)",
    "INSERT INTO receipts VALUES ('acme', 1, 'one'), ('globex', 1, 'one')",
  ];
  const AFTER = [
    "INSERT INTO lines VALUES (3, 'i1', 'new')",
    "UPDATE payments SET cents = 125 WHERE invoice_id = 'i1' AND attempt = 1",
    "DELETE FROM lines WHERE id = 1",
    "UPDATE receipts SET number = 2 WHERE organization_id = 'acme'",
  ];

  test("SQLite: old rows are taken in, and each write is synced where its row is", async () => {
    const file = new Database(":memory:");
    for (const each of [...DDL, ...BEFORE]) file.run(each);
    const database = overSqlite({ client: file });
    const server = await createServer({ schema, procedures, database, auth, log: () => undefined });
    expect((await server.api.lines(acme)).unwrap().data).toMatchObject([{ id: 1 }]);
    for (const each of AFTER) file.run(each);
    const kept = () =>
      file
        .query("SELECT tbl, key, partition FROM syncmesh_state_rows WHERE tbl <> 'invoices'")
        .values()
        .map((row) => row.join(" "))
        .toSorted();
    const wanted = [
      "lines 1 organization:acme",
      "lines 2 organization:globex",
      "lines 3 organization:acme",
      "payments i1/1 organization:acme",
      "receipts acme/1 organization:acme",
      "receipts acme/2 organization:acme",
      "receipts globex/1 organization:globex",
    ];
    await until(() => kept().length === wanted.length);
    expect(kept()).toEqual(wanted);
    const ids = async () => (await server.api.lines(acme)).unwrap().data.map(({ id }) => id);
    expect(await until(async () => (await ids()).join() === "3")).toBe(true);
    await server.close();
  });

  const url = Bun.env["SYNCMESH_PG_URL"];
  test.skipIf(url === undefined)(
    "Postgres: the same",
    async () => {
      const pgInvoices = pgTable("invoices", {
        id: pgText().primaryKey(),
        organizationId: pgText("organization_id").notNull(),
      });
      const pgLines = pgTable("lines", {
        id: pgInteger().primaryKey(),
        invoiceId: pgText("invoice_id").notNull(),
        what: pgText().notNull(),
      });
      const pgPayments = pgTable(
        "payments",
        {
          invoiceId: pgText("invoice_id").notNull(),
          attempt: pgInteger().notNull(),
          cents: pgInteger().notNull(),
        },
        (table) => [pgKey({ columns: [table.invoiceId, table.attempt] })],
      );
      const pgReceipts = pgTable(
        "receipts",
        {
          organizationId: pgText("organization_id").notNull(),
          number: pgInteger().notNull(),
          note: pgText().notNull(),
        },
        (table) => [pgKey({ columns: [table.organizationId, table.number] })],
      );
      const pgSchema = syncSchema({
        tables: {
          invoices: {
            table: pgInvoices,
            partition: organization,
            writes: "server",
            allow: ({ user }) => ({ read: user.role("member") }),
          },
          lines: {
            table: pgLines,
            partition: organization.through(pgInvoices, pgLines.invoiceId),
            writes: "server",
            allow: ({ user }) => ({ read: user.role("member") }),
          },
          payments: {
            table: pgPayments,
            partition: organization.through(pgInvoices, pgPayments.invoiceId),
            writes: "server",
            allow: ({ user }) => ({ read: user.role("member") }),
          },
          receipts: {
            table: pgReceipts,
            partition: organization,
            writes: "server",
            allow: ({ user }) => ({ read: user.role("member") }),
          },
        },
      });
      const pgProcedures = {
        lines: pgSchema.query
          .partition(organization)
          .handler(({ db }) => db.select().from(pgLines).orderBy(pgLines.id)),
      };
      const name = `sm_pointed_${crypto.randomUUID().slice(0, 8)}`;
      const admin = new SQL(url ?? "", { max: 1 });
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const at = new URL(url ?? "");
      at.pathname = `/${name}`;
      const client = new SQL(at.href, { max: 4 });
      try {
        for (const each of [...DDL, ...BEFORE]) await client.unsafe(each);
        const database = overPostgres({ client });
        const server = await createServer({
          schema: pgSchema,
          procedures: pgProcedures,
          database,
          auth,
          log: () => undefined,
        });
        for (const each of AFTER) await client.unsafe(each);
        const kept = async () =>
          (
            await client`SELECT tbl, key, partition FROM syncmesh.state_rows WHERE tbl <> 'invoices'`
          )
            .map(
              (row: { readonly tbl: string; readonly key: string; readonly partition: string }) =>
                [row.tbl, row.key, row.partition].join(" "),
            )
            .toSorted();
        const wanted = [
          "lines 1 organization:acme",
          "lines 2 organization:globex",
          "lines 3 organization:acme",
          "payments i1/1 organization:acme",
          "receipts acme/1 organization:acme",
          "receipts acme/2 organization:acme",
          "receipts globex/1 organization:globex",
        ];
        await until(async () => (await kept()).length === wanted.length);
        expect(await kept()).toEqual(wanted);
        const ids = async () => (await server.api.lines(acme)).unwrap().data.map(({ id }) => id);
        expect(await until(async () => (await ids()).join() === "3")).toBe(true);
        await server.close();
      } finally {
        await client.close();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await admin.close();
      }
    },
    60_000,
  );
});

describe("what is refused where it is written", () => {
  test("a table devices write, on either side", () => {
    expect(() =>
      syncSchema({
        tables: {
          invoices: {
            table: invoices,
            partition: organization,
            allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
          },
          lines: {
            table: lines,
            partition: organization.through(invoices, lines.invoiceId),
            writes: "server",
            allow: ({ user }) => ({ read: user.role("member") }),
          },
        },
      }),
    ).toThrow("devices write invoices");
    expect(() =>
      syncSchema({
        tables: {
          payments: {
            table: receipts,
            partition: organization,
            allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
          },
        },
      }),
    ).toThrow("of several columns");
  });
});
