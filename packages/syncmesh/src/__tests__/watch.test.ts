import type { WatchedChange } from "syncmesh/server";

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createServer } from "syncmesh/server";
import { z } from "zod";

import { until } from "./fixtures.js";

/** `server.watch(table, fn)` (plan/api-redesign.md, D-16) over a real one-copy server. */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text("note_body").notNull(),
});
const tags = sqliteTable("tags", { id: text().primaryKey(), organizationId: text().notNull() });
const organization = partition("organization", { roles: ranked("member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
    tags: {
      table: tags,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const entry = z.object({ id: z.string(), body: z.string() });
const procedures = {
  notes: {
    add: schema.mutation
      .partition(organization)
      .input(entry)
      .handler(async ({ db, input }) => {
        await db.insert(notes).values({ id: input.id, body: input.body });
      }),
    remove: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db }) => {
        await db.delete(notes);
      }),
    tag: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(tags).values({ id: input.id });
      }),
  },
};
const auth = {
  user: () => ({ id: "ada" }),
  memberships: () => [organization.membership("acme", "member")],
};
const open = (client: Database) =>
  createServer({
    schema,
    procedures,
    database: drizzle({ client }),
    auth,
    secret: "09".repeat(32),
    log: () => undefined,
  });
type Seen = WatchedChange<typeof notes.$inferSelect>;
const acme = { organizationId: "acme" };

describe("server.watch", () => {
  test("hands over each change of its table, in every partition, with the row", async () => {
    const server = await open(new Database(":memory:"));
    const seen: Seen[] = [];
    server.watch(notes, (change) => void seen.push(change));
    (await server.api.notes.add({ ...acme, id: "n1", body: "one" })).unwrap();
    (await server.api.notes.tag({ ...acme, id: "t1" })).unwrap();
    (await server.api.notes.add({ organizationId: "globex", id: "n2", body: "two" })).unwrap();
    expect(await until(() => seen.length === 2)).toBe(true);
    expect(seen.map(({ kind, key, row, partition: at }) => ({ kind, key, row, at }))).toEqual([
      { kind: "insert", key: "n1", row: { id: "n1", ...acme, body: "one" }, at: acme },
      {
        kind: "insert",
        key: "n2",
        row: { id: "n2", organizationId: "globex", body: "two" },
        at: { organizationId: "globex" },
      },
    ]);
    expect(seen[0]?.changed.toSorted()).toEqual(["body", "id"]);
    (await server.api.notes.remove({ ...acme, id: "n1" })).unwrap();
    expect(await until(() => seen.length === 3)).toBe(true);
    expect(seen[2]).toMatchObject({ kind: "delete", key: "n1", row: undefined, changed: [] });
    await server.close();
  });

  test("goes on after a restart from the change that was not finished", async () => {
    const client = new Database(":memory:");
    const first = await open(client);
    const before: string[] = [];
    first.watch(notes, ({ key }) => {
      if (key === "n2") throw new Error("the mail service is down");
      before.push(key);
    });
    (await first.api.notes.add({ ...acme, id: "n1", body: "one" })).unwrap();
    (await first.api.notes.add({ ...acme, id: "n2", body: "two" })).unwrap();
    expect(await until(() => before.length === 1)).toBe(true);
    await first.close();
    const second = await open(client);
    (await second.api.notes.add({ ...acme, id: "n3", body: "three" })).unwrap();
    const after: string[] = [];
    second.watch(notes, ({ key }) => void after.push(key));
    expect(await until(() => after.length === 2)).toBe(true);
    expect(after).toEqual(["n2", "n3"]);
    await second.close();
  });

  test("a watcher that throws is given the change again, and one beside it is not", async () => {
    const server = await open(new Database(":memory:"));
    const steady: string[] = [];
    const flaky: string[] = [];
    let failures = 1;
    server.watch(notes, ({ key }) => void steady.push(key));
    const stop = server.watch(notes, ({ key }) => {
      if (failures-- > 0) throw new Error("not yet");
      flaky.push(key);
    });
    (await server.api.notes.add({ ...acme, id: "n1", body: "one" })).unwrap();
    expect(await until(() => flaky.length === 1, 1000)).toBe(true);
    expect(steady).toEqual(["n1"]);
    stop();
    (await server.api.notes.add({ ...acme, id: "n2", body: "two" })).unwrap();
    expect(await until(() => steady.length === 2)).toBe(true);
    expect(flaky).toEqual(["n1"]);
    await server.close();
  });
});
