import { Temporal } from "@syncmesh/temporal";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { createTime, until } from "./fixtures.js";

/** Rows that go, rows that go with them, and rows nobody may use (plan/api-redesign.md, 15.5 and 15.14). */
const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  title: text().notNull(),
  authorId: text().notNull(),
  authorName: text(),
});
const blocks = sqliteTable("blocks", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  pageId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    pages: {
      table: pages,
      partition: organization,
      userData: ({ row, subject, eq: same }) => ({
        where: same(row.authorId, subject.id),
        clear: { authorName: "Former member" },
      }),
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
    blocks: {
      table: blocks,
      partition: organization,
      follows: { table: pages, column: blocks.pageId },
      userData: ({ row, subject, eq: same }) => ({ where: same(row.authorId, subject.id) }),
      // a block is its author's to delete, but goes with its page whoever deletes that
      allow: ({ user, row, eq: same }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: same(row.authorId, user.id),
      }),
    },
  },
});
const { query, mutation } = schema;
const id = z.object({ id: z.string() });
const procedures = {
  pages: query
    .partition(organization)
    .handler(({ db }) => db.select().from(pages).orderBy(pages.id)),
  blocks: query
    .partition(organization)
    .handler(({ db }) => db.select().from(blocks).orderBy(blocks.id)),
  page: mutation
    .partition(organization)
    .input(id.extend({ title: z.string() }))
    .handler(async ({ db, input, user }) => {
      await db.insert(pages).values({
        id: input.id,
        title: input.title,
        authorId: user.id,
        authorName: user.name,
      });
    }),
  rename: mutation
    .partition(organization)
    .input(id.extend({ title: z.string() }))
    .handler(async ({ db, input }) => {
      await db.update(pages).set({ title: input.title }).where(eq(pages.id, input.id));
    }),
  block: mutation
    .partition(organization)
    .input(id.extend({ pageId: z.string() }))
    .handler(async ({ db, input, user }) => {
      await db
        .insert(blocks)
        .values({ id: input.id, pageId: input.pageId, body: "text", authorId: user.id });
    }),
  removePage: mutation
    .partition(organization)
    .input(id)
    .handler(async ({ db, input }) => {
      await db.delete(pages).where(eq(pages.id, input.id));
    }),
};

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});
const acme = { organizationId: "acme" };
const world = async () => {
  const time = createTime();
  const server = await createTestServer({
    schema,
    procedures,
    now: time.now,
    log: () => undefined,
  });
  closing.push(() => server.close());
  const device = async (name: string, reachable = () => true) => {
    const client = openTestDevice(
      server,
      { user: { id: name, name }, membership: organization.membership("acme", "member") },
      { reachable, schedule: time.schedule },
    );
    closing.push(() => client.close());
    expect(await until(() => client.auth.user?.id === name)).toBe(true);
    return client;
  };
  return { time, server, device };
};
type Device = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["device"]>>;
const titles = async (from: Device) =>
  (await from.api.pages(acme)).unwrap().data.map((page) => page.title);
const bodies = async (from: Device) =>
  (await from.api.blocks(acme)).unwrap().data.map((block) => block.id);
const reads = (from: Device, wanted: readonly string[]) =>
  until(async () => (await titles(from)).join() === wanted.join());
/** Everything a device keeps, as text: what is left of a value anywhere in its copy. */
const holds = async (from: Device, value: string): Promise<boolean> => {
  const { engine } = await from["~mesh"].opened;
  const events = (await engine.eventsSince(new Map())).unwrap();
  const said = JSON.stringify(
    events.map(({ event }) => event.changes.map((change) => Object.values(change).map(String))),
  );
  const cells = events.flatMap(({ event }) =>
    event.changes.flatMap((change) =>
      "row" in change ? [...change.row.values()].map(String) : [],
    ),
  );
  const rows = [...engine.state().values()].flatMap((table) =>
    [...table.values()].flatMap(({ cells: held }) =>
      [...held.values()].map((cell) => String(cell.value)),
    ),
  );
  return said.includes(value) || cells.includes(value) || rows.includes(value);
};

describe("follows", () => {
  test("a page takes its blocks with it, whoever wrote them, on every device", async () => {
    const { device } = await world();
    const [ada, bob] = [await device("ada"), await device("bob")];
    (await ada.api.page({ ...acme, id: "p1", title: "Plan" })).unwrap();
    expect(await reads(bob, ["Plan"])).toBe(true);
    (await bob.api.block({ ...acme, id: "b1", pageId: "p1" })).unwrap();
    expect(await until(async () => (await bodies(ada)).length === 1)).toBe(true);
    // the block is bob's, and ada may not delete it; she may delete the page it is on
    const removed = (await ada.api.removePage({ ...acme, id: "p1" })).unwrap();
    expect(removed.changes.map(({ table, kind }) => `${table} ${kind}`).sort()).toEqual([
      "blocks delete",
      "pages delete",
    ]);
    expect((await removed.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    expect(await until(async () => (await bodies(bob)).length === 0)).toBe(true);
  });

  test("a block that arrives after its page is gone goes the same way", async () => {
    const { server, device } = await world();
    let online = true;
    const [ada, bob] = [await device("ada"), await device("bob", () => online)];
    (await ada.api.page({ ...acme, id: "p1", title: "Plan" })).unwrap();
    expect(await reads(bob, ["Plan"])).toBe(true);
    await server.settled();
    online = false;
    for (const transport of (await bob["~mesh"].opened).transports.list()) transport.wake?.();
    (await bob.api.block({ ...acme, id: "b1", pageId: "p1" })).unwrap();
    const removed = (await ada.api.removePage({ ...acme, id: "p1" })).unwrap();
    (await removed.accepted({ within: { seconds: 5 } })).unwrap();
    online = true;
    expect(await until(async () => (await titles(bob)).length === 0)).toBe(true);
    expect(await until(async () => (await bodies(bob)).length === 0)).toBe(true);
    expect((await server.api.blocks(acme)).unwrap().data).toEqual([]);
  }, 30_000);
});

describe("server.erase", () => {
  test("hides rows at once everywhere, brings them back, and after seven days destroys them", async () => {
    const { time, server, device } = await world();
    const [ada, bob] = [await device("ada"), await device("bob")];
    (await ada.api.page({ ...acme, id: "p1", title: "Secret" })).unwrap();
    (await ada.api.page({ ...acme, id: "p2", title: "Plan" })).unwrap();
    expect(await reads(bob, ["Secret", "Plan"])).toBe(true);
    (await bob.api.block({ ...acme, id: "b1", pageId: "p1" })).unwrap();
    expect(await until(async () => (await bodies(ada)).length === 1)).toBe(true);
    await server.settled();

    const about = { rows: { table: pages, where: eq(pages.id, "p1") } };
    const erasure = (await server.erase(about)).unwrap();
    // the page, and the block that belongs with it
    expect(erasure).toMatchObject({ state: "hidden", rows: 2 });
    expect([await reads(ada, ["Plan"]), await reads(bob, ["Plan"])]).toEqual([true, true]);
    expect(await bodies(bob)).toEqual([]);
    const late = await ada.api.page({ ...acme, id: "p1", title: "Again" });
    expect(late.isErr() && late.error.message).toContain("erased");

    expect((await server.erasures.rescind(erasure.id)).unwrap().state).toBe("ended");
    expect(await reads(bob, ["Secret", "Plan"])).toBe(true);
    expect(await bodies(bob)).toEqual(["b1"]);

    const again = (await server.erase(about, { after: { seconds: 0 } })).unwrap();
    expect(again.state).toBe("done");
    expect((await server.erasures.rescind(again.id)).isErr()).toBe(true);
    for (const client of [ada, bob]) {
      expect(await reads(client, ["Plan"])).toBe(true);
      expect(await until(async () => !(await holds(client, "Secret")))).toBe(true);
    }
    // nor does the device that wrote it keep it in its list of refused writes, which it is not
    const { query } = await ada["~mesh"].opened;
    const kept = async (table: string) =>
      (await query?.(`SELECT count(*) FROM ${table}`))?.[0]?.[0];
    expect(await until(async () => (await kept("syncmesh.refused_writes")) === 0)).toBe(true);
    expect(await kept("syncmesh.write_inputs")).toBe(0);
    // a device that comes later never hears of it
    const eve = await device("eve");
    expect(await reads(eve, ["Plan"])).toBe(true);
    expect(await holds(eve, "Secret")).toBe(false);
    void time;
  }, 30_000);

  test("a write a device made while it was away does not bring a row back", async () => {
    const { server, device } = await world();
    let online = true;
    const [ada, bob] = [await device("ada"), await device("bob", () => online)];
    (await ada.api.page({ ...acme, id: "p1", title: "Secret" })).unwrap();
    expect(await reads(bob, ["Secret"])).toBe(true);
    await server.settled();
    online = false;
    const { transports } = await bob["~mesh"].opened;
    for (const transport of transports.list()) transport.wake?.();
    const edit = (await bob.api.rename({ ...acme, id: "p1", title: "Still secret" })).unwrap();
    (
      await server.erase(
        { rows: { table: pages, where: eq(pages.id, "p1") } },
        { after: { seconds: 0 } },
      )
    ).unwrap();
    online = true;
    expect(await until(() => edit.status().server === "refused")).toBe(true);
    // what he typed is his to see until he dismisses it, and nobody else ever has it
    expect((await bob.writes.refused()).unwrap()).toHaveLength(1);
    expect(await reads(bob, [])).toBe(true);
    expect(await reads(ada, [])).toBe(true);
    expect((await server.api.pages(acme)).unwrap().data).toEqual([]);
  }, 30_000);

  test("one person's rows go, and what stays of others' loses their name", async () => {
    const { server, device } = await world();
    const [ada, bob] = [await device("ada"), await device("bob")];
    (await ada.api.page({ ...acme, id: "p1", title: "Plan" })).unwrap();
    (await ada.api.block({ ...acme, id: "b1", pageId: "p1" })).unwrap();
    expect(await reads(bob, ["Plan"])).toBe(true);
    (await bob.api.block({ ...acme, id: "b2", pageId: "p1" })).unwrap();
    (await bob.api.rename({ ...acme, id: "p1", title: "Our plan" })).unwrap();
    expect(await reads(ada, ["Our plan"])).toBe(true);
    await server.settled();
    const erasure = (await server.erase({ user: "ada" }, { after: { seconds: 0 } })).unwrap();
    expect(erasure.state).toBe("done");
    // the page stays with what bob wrote; ada's block is gone, and so is her name everywhere
    expect(await until(async () => (await bodies(bob)).join() === "b2")).toBe(true);
    const page = async () => (await bob.api.pages(acme)).unwrap().data[0];
    expect(await until(async () => (await page())?.authorName === "Former member")).toBe(true);
    expect((await page())?.title).toBe("Our plan");
  }, 30_000);
});

describe("server.restrict", () => {
  test("nobody uses the rows until it is lifted, and then they are as they were", async () => {
    const { time, server, device } = await world();
    const [ada, bob] = [await device("ada"), await device("bob")];
    (await ada.api.page({ ...acme, id: "p1", title: "Record" })).unwrap();
    expect(await reads(bob, ["Record"])).toBe(true);
    await server.settled();
    const held = (
      await server.restrict(
        { rows: { table: pages, where: eq(pages.id, "p1") } },
        { reason: "retention: clinical records", until: time.now().add({ hours: 24 }) },
      )
    ).unwrap();
    expect([await reads(ada, []), await reads(bob, [])]).toEqual([true, true]);
    expect((await server.api.pages(acme)).unwrap().data).toEqual([]);
    expect(await until(async () => !(await holds(bob, "Record")))).toBe(true);
    const kept = (await server.restrictions.read(held.id, { reason: "court order" })).unwrap();
    expect(kept.map(({ key, row }) => [key, row["title"]])).toEqual([["p1", "Record"]]);
    expect((await server.restrictions.lift(held.id)).unwrap().state).toBe("ended");
    expect([await reads(ada, ["Record"]), await reads(bob, ["Record"])]).toEqual([true, true]);
    expect(Temporal.Instant.compare(held.until ?? time.now(), time.now())).toBe(1);
  }, 30_000);

  test("a whole organization is suspended, and takes no write", async () => {
    const { server, device } = await world();
    const ada = await device("ada");
    (await ada.api.page({ ...acme, id: "p1", title: "Plan" })).unwrap();
    await server.settled();
    const held = (
      await server.restrict({ partition: organization.withId("acme") }, { reason: "unpaid" })
    ).unwrap();
    expect(await reads(ada, [])).toBe(true);
    const refused = await ada.api.page({ ...acme, id: "p2", title: "More" });
    expect(refused.isErr() && refused.error.message).toContain("restricted");
    (await server.restrictions.lift(held.id)).unwrap();
    expect(await reads(ada, ["Plan"])).toBe(true);
    expect((await ada.api.page({ ...acme, id: "p2", title: "More" })).isOk()).toBe(true);
  }, 30_000);
});
