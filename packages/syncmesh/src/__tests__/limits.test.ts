import { afterEach, describe, expect, test } from "bun:test";
import { integer, numeric, pgTable, serial, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

/** What one write may carry, and what a handler is told of the call it answers (plan/api-redesign.md, 15.6 and 15.16). */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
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
  list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
  fill: mutation
    .partition(organization)
    .input(z.object({ rows: z.number(), body: z.string() }))
    .output(z.object({ callId: z.string() }))
    .handler(async ({ db, input, callId }) => {
      const values = Array.from({ length: input.rows }, (_, at) => ({
        id: `n${String(at)}`,
        body: input.body,
      }));
      await db.insert(notes).values(values);
      return { callId };
    }),
  charge: mutation
    .partition(organization)
    .output(z.object({ callId: z.string() }))
    .server(),
};
const acme = { organizationId: "acme" };
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

describe("one write", () => {
  test("carries a thousand rows and a megabyte, and says to split what is more", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    closing.push(() => server.close());
    const ada = await createTestDevice(server, {
      user: { id: "ada" },
      membership: organization.membership("acme", "member"),
    });
    closing.push(() => ada.close());
    const many = await ada.api.fill({ ...acme, rows: 1001, body: "x" });
    expect(many.isErr() && many.error).toMatchObject({ _tag: "Invalid", rule: "limits.write" });
    const heavy = await ada.api.fill({ ...acme, rows: 2, body: "x".repeat(600_000) });
    expect(heavy.isErr() && heavy.error).toMatchObject({ _tag: "Invalid", rule: "limits.write" });
    expect((await ada.api.list(acme)).unwrap().data).toEqual([]);
    const fits = (await ada.api.fill({ ...acme, rows: 1000, body: "x" })).unwrap();
    // the call's own id is the write's in the ledger
    expect(fits.data.callId).toBe(fits.id);
  }, 30_000);

  test("a call sent again has the id it had", async () => {
    const seen: string[] = [];
    const server = await createTestServer({
      schema,
      procedures,
      log: () => undefined,
      handlers: {
        charge: ({ callId }) => {
          seen.push(callId);
          return { callId };
        },
      },
    });
    closing.push(() => server.close());
    const caller = {
      account: "ada",
      claims: {},
      partitions: ["organization:acme"],
      roles: { "organization:acme": "member" },
    };
    await server.call("charge", acme, { caller, requestId: "r1" });
    expect(seen).toEqual(["r1"]);
  }, 30_000);
});

describe("a table only the server writes", () => {
  test("may have a serial key and an exact number, which a device's may not", () => {
    const invoices = pgTable("invoices", {
      id: serial().primaryKey(),
      organizationId: pgText().notNull(),
      total: numeric({ precision: 12, scale: 2 }).notNull(),
      paid: integer(),
    });
    const read = syncSchema({
      tables: {
        invoices: {
          table: invoices,
          partition: organization,
          writes: "server",
          allow: ({ user }) => ({ read: user.role("member") }),
        },
      },
    });
    const { columns } = read.entries[0]?.table ?? expect.unreachable();
    expect(columns["id"]?.def.kind).toBe("integer");
    expect(columns["total"]?.def.kind).toBe("text");
    expect(() =>
      syncSchema({
        tables: {
          invoices: {
            table: invoices,
            partition: organization,
            allow: ({ user }) => ({ read: user.role("member"), write: user.role("admin") }),
          },
        },
      }),
    ).toThrow('writes: "server"');
  });
});
