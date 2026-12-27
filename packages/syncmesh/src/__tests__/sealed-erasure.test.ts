import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

/** Erasing what the server keeps and does not read (plan/api-redesign.md, 15.5, B1). */
const reports = sqliteTable("reports", {
  id: text().primaryKey(),
  embargoId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const embargo = partition("embargo", { sealed: true, roles: ranked("admin") });
const schema = syncSchema({
  tables: {
    reports: {
      table: reports,
      partition: embargo,
      userData: ({ row, subject, eq: same }) => ({ where: same(row.authorId, subject.id) }),
      allow: ({ user }) => ({ read: user.role("admin"), write: user.role("admin") }),
    },
  },
});
const procedures = {
  list: schema.query
    .partition(embargo)
    .handler(({ db }) => db.select().from(reports).orderBy(reports.id)),
  add: schema.mutation
    .partition(embargo)
    .input(z.object({ ids: z.array(z.string()), body: z.string() }))
    .handler(async ({ db, input, user }) => {
      for (const id of input.ids)
        await db.insert(reports).values({ id, body: input.body, authorId: user.id });
    }),
};
const cve = { embargoId: "cve" };
const memberships = [embargo.membership("cve", "admin")];
const now = { after: { seconds: 0 } };

const world = async () => {
  const said: string[] = [];
  const driver = bunSqliteDriver(":memory:");
  const log = ({ level, message }: { readonly level: string; readonly message: string }): void => {
    if (level === "warn") said.push(message);
  };
  const server = await createTestServer({ schema, procedures, log }, { driver });
  const device = (id: string) => createTestDevice(server, { user: { id }, memberships });
  const [ada, bob] = [await device("ada"), await device("bob")];
  // one write of two rows: erasing one has to leave the other standing
  (await ada.api.add({ ...cve, ids: ["r1", "r2"], body: "by ada" })).unwrap();
  (await bob.api.add({ ...cve, ids: ["r3"], body: "by bob" })).unwrap();
  await server.settled();
  return { said, driver, server, ada, bob, device };
};
type Device = Awaited<ReturnType<typeof world>>["ada"];
const held = async (from: Device) =>
  (await from.api.list(cve))
    .unwrap()
    .data.map(({ id, body }) => `${id} ${body}`)
    .join();
const holds = (from: Device, wanted: string) => until(async () => (await held(from)) === wanted);

test("a row is erased from a sealed partition only where the call says it may be opened", async () => {
  const { server, driver, ada, bob, device } = await world();
  const r1 = { rows: { table: reports, where: eq(reports.id, "r1") } };
  expect((await server.erase(r1, now)).isErr()).toBe(true);
  expect(await held(bob)).toBe("r1 by ada,r2 by ada,r3 by bob");
  const erased = (await server.erase(r1, { ...now, openSealed: true })).unwrap();
  expect(erased).toMatchObject({ state: "done", rows: 1, events: 1 });
  for (const each of [ada, bob]) expect(await holds(each, "r2 by ada,r3 by bob")).toBe(true);
  // whoever comes later reads what stayed, out of the server's sealed word for it
  expect(await holds(await device("cy"), "r2 by ada,r3 by bob")).toBe(true);
  // the server read it in memory alone: none of it is in a row it keeps
  for (const from of ["reports", "syncmesh_state_rows WHERE tbl = 'reports'"])
    expect(await driver.all(`SELECT count(*) FROM ${from}`)).toEqual([[0]]);
  await server.close();
});

test("what is one person's there goes with them, and is named when it was left", async () => {
  const { server, said, bob } = await world();
  (await server.erase({ user: "ada" }, now)).unwrap();
  expect(said.join()).toContain("1 sealed partition(s)");
  expect(await held(bob)).toContain("by ada");
  (await server.erase({ user: "ada" }, { ...now, openSealed: true })).unwrap();
  expect(await holds(bob, "r3 by bob")).toBe(true);
  await server.close();
});

test("a whole sealed partition is erased with none of it opened", async () => {
  const { server, ada, bob } = await world();
  const about = { partition: embargo.withId("cve") };
  const hidden = (await server.erase(about)).unwrap();
  for (const each of [ada, bob]) expect(await holds(each, "")).toBe(true);
  (await server.erasures.rescind(hidden.id)).unwrap();
  for (const each of [ada, bob])
    expect(await holds(each, "r1 by ada,r2 by ada,r3 by bob")).toBe(true);
  const gone = (await server.erase(about, now)).unwrap();
  expect(gone.events).toBe(2);
  for (const each of [ada, bob]) expect(await holds(each, "")).toBe(true);
  await server.close();
});
