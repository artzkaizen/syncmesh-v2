import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  slug: text().notNull(),
});
const organization = partition("organization", { roles: ranked("member") });
const schema = syncSchema({
  tables: {
    pages: {
      table: pages,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const procedures = {
  list: schema.query
    .partition(organization)
    .handler(({ db }) => db.select().from(pages).orderBy(pages.id)),
  add: schema.mutation
    .partition(organization)
    .input(z.object({ id: z.string(), slug: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(pages).values(input);
    }),
};
const acme = { organizationId: "acme" };

test("a value a unique column of the server's has already is refused for good, and what follows goes on", async () => {
  const driver = bunSqliteDriver(":memory:");
  const server = await createTestServer({ schema, procedures, log: () => undefined }, { driver });
  await driver.run("CREATE UNIQUE INDEX pages_slug ON pages (organizationId, slug)");
  const member = (id: string) => ({
    user: { id },
    membership: organization.membership("acme", "member"),
  });
  const [ada, bob] = await Promise.all([
    createTestDevice(server, member("ada")),
    createTestDevice(server, member("bob")),
  ]);
  const first = (await ada.api.add({ ...acme, id: "p1", slug: "home" })).unwrap();
  (await first.accepted({ within: { seconds: 5 } })).unwrap();
  // Bob's device had not heard: only the server's database says a slug is one page's
  const second = (await bob.api.add({ ...acme, id: "p2", slug: "home" })).unwrap();
  const after = (await bob.api.add({ ...acme, id: "p3", slug: "about" })).unwrap();
  expect(await until(() => second.status().server === "refused")).toBe(true);
  expect(second.status().reason?.tag).toBe("conflict");
  expect(await until(() => after.status().server === "accepted")).toBe(true);
  const ids = async (from: typeof bob) =>
    (await from.api.list(acme)).unwrap().data.map(({ id }) => id);
  expect(await until(async () => (await ids(bob)).join() === "p1,p3")).toBe(true);
  expect(await until(async () => (await ids(ada)).join() === "p1,p3")).toBe(true);
  await Promise.all([ada.close(), bob.close()]);
  await server.close();
});
