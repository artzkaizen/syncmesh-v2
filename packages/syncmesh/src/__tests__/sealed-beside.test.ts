import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

/** A kind of partition the server cannot read, declared beside one it can. */
const issues = sqliteTable("issues", {
  id: text().primaryKey(),
  workspaceId: text().notNull(),
  status: text().notNull(),
  rank: integer().notNull(),
});
const reports = sqliteTable("reports", {
  id: text().primaryKey(),
  embargoId: text().notNull(),
  body: text().notNull(),
});
const workspace = partition("workspace", { roles: ranked("admin", "member") });
const embargo = partition("embargo", { sealed: true, roles: ranked("admin") });
const schema = syncSchema({
  tables: {
    issues: {
      table: issues,
      partition: workspace,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
    reports: {
      table: reports,
      partition: embargo,
      allow: ({ user }) => ({ read: user.role("admin"), write: user.role("admin") }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  /** The first `take` of each status, which one query can only say with a window. */
  top: query
    .partition(workspace)
    .input(z.object({ take: z.number() }))
    .handler(({ db, input }) => {
      const placed = db
        .select({
          id: issues.id,
          status: issues.status,
          within:
            sql<number>`row_number() over (partition by ${issues.status} order by ${issues.rank})`.as(
              "within",
            ),
        })
        .from(issues)
        .as("placed");
      return db
        .select({ id: placed.id })
        .from(placed)
        .where(sql`${placed.within} <= ${input.take}`)
        .orderBy(placed.id);
    }),
  file: mutation
    .partition(workspace)
    .input(z.object({ id: z.string(), status: z.string(), rank: z.number() }))
    .handler(async ({ db, input }) => {
      await db.insert(issues).values({ id: input.id, status: input.status, rank: input.rank });
    }),
  reports: query.partition(embargo).handler(({ db }) => db.select().from(reports)),
  report: mutation
    .partition(embargo)
    .input(z.object({ id: z.string(), body: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(reports).values({ id: input.id, body: input.body });
    }),
};

test("a sealed kind of partition does not keep the ones beside it from syncing", async () => {
  const server = await createTestServer({ schema, procedures, log: () => undefined });
  const memberships = [workspace.membership("acme", "member"), embargo.membership("cve", "admin")];
  const ada = await createTestDevice(server, { user: { id: "ada" }, memberships });
  const bob = await createTestDevice(server, { user: { id: "bob" }, memberships });
  expect(ada.status.get().state).toBe("up-to-date");

  const acme = { workspaceId: "acme" };
  for (const [id, status, rank] of [
    ["a", "todo", 2],
    ["b", "todo", 1],
    ["c", "done", 1],
  ] as const)
    (await ada.api.file({ ...acme, id, status, rank })).unwrap();
  (await ada.api.report({ embargoId: "cve", id: "r1", body: "not yet public" })).unwrap();
  await server.settled();

  const first = (await bob.api.top({ ...acme, take: 1 })).unwrap().data;
  expect(first.map((row) => row.id)).toEqual(["b", "c"]);
  const told = (await bob.api.reports({ embargoId: "cve" })).unwrap().data;
  expect(told.map((row) => row.body)).toEqual(["not yet public"]);
  await server.close();
});

const cve = { embargoId: "cve" };
const inside = [embargo.membership("cve", "admin")];

test("the server holds a sealed row and cannot read it, and says it stored it", async () => {
  const server = await createTestServer({ schema, procedures, log: () => undefined });
  const ada = await createTestDevice(server, { user: { id: "ada" }, memberships: inside });
  const written = (await ada.api.report({ ...cve, id: "r1", body: "not yet public" })).unwrap();
  (await written.accepted({ within: { seconds: 5 } })).unwrap();
  // the server's own node is handed no key, so what it is asked to read there it refuses
  expect((await server.as({ id: "ada" }).reports(cve)).isErr()).toBe(true);
  await server.close();
});

test("whoever is taken out reads what they had, and nothing written after", async () => {
  const server = await createTestServer({ schema, procedures, log: () => undefined });
  const ada = await createTestDevice(server, { user: { id: "ada" }, memberships: inside });
  const user = { id: "bob" };
  const bob = await createTestDevice(server, { user, memberships: inside });
  (await ada.api.report({ ...cve, id: "r1", body: "before" })).unwrap();
  await server.settled();
  (await server.access.revoke("bob")).unwrap();
  await server.settled();
  (await ada.api.report({ ...cve, id: "r2", body: "after" })).unwrap();
  // somebody who comes in later is given every key there has been
  const carol = await createTestDevice(server, { user: { id: "carol" }, memberships: inside });
  await server.settled();
  const bodies = async (device: typeof ada) =>
    (await device.api.reports(cve)).map((read) => read.data.map((row) => row.body).toSorted());
  expect((await bodies(carol)).unwrap()).toEqual(["after", "before"]);
  expect((await bodies(ada)).unwrap()).toEqual(["after", "before"]);
  expect((await bodies(bob)).unwrapOr([])).not.toContain("after");
  await server.close();
});
