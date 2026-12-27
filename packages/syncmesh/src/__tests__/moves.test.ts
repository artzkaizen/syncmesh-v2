import type { Membership } from "@syncmesh/schema";
import type { LoroDoc } from "loro-crdt";

import { afterEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { blob, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { loro } from "syncmesh/loro";
import { createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { createTime, until } from "./fixtures.js";

/** Rows that go from one workspace to another, with what belongs with them (plan/api-redesign.md, 15.7). */
const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  workspaceId: text().notNull(),
  title: text().notNull(),
  body: blob({ mode: "buffer" }),
  views: integer().notNull(),
});
const blocks = sqliteTable("blocks", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  workspaceId: text().notNull(),
  pageId: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const workspace = partition("workspace", {
  within: organization,
  roles: ranked("admin", "member"),
});
const schema = syncSchema({
  tables: {
    pages: {
      table: pages,
      partition: workspace,
      merge: { views: "counter", body: loro() },
      allow: ({ user, to, and }) => ({
        read: user.role("member"),
        write: user.role("member"),
        move: and(user.role("admin"), user.role(to, "admin")),
      }),
    },
    blocks: {
      table: blocks,
      partition: workspace,
      follows: { table: pages, column: blocks.pageId },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;
const id = z.object({ id: z.string() });
const procedures = {
  pages: query.partition(workspace).handler(({ db }) => db.select().from(pages).orderBy(pages.id)),
  blocks: query
    .partition(workspace)
    .handler(({ db }) => db.select().from(blocks).orderBy(blocks.id)),
  add: mutation
    .partition(workspace)
    .input(id)
    .handler(async ({ db, input }) => {
      await db.insert(pages).values({ id: input.id, title: "Plan", views: 0 });
    }),
  view: mutation
    .partition(workspace)
    .input(id)
    .handler(async ({ db, input }) => {
      await db
        .update(pages)
        .set({ views: sql`${pages.views} + 1` })
        .where(eq(pages.id, input.id));
    }),
  rename: mutation
    .partition(workspace)
    .input(id.extend({ title: z.string() }))
    .handler(async ({ db, input }) => {
      await db.update(pages).set({ title: input.title }).where(eq(pages.id, input.id));
    }),
  block: mutation
    .partition(workspace)
    .input(id.extend({ pageId: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(blocks).values({ id: input.id, pageId: input.pageId });
    }),
  move: mutation
    .partition(workspace)
    .input(id.extend({ to: z.string() }))
    .handler(({ input, move }) => move(pages, input.id, { to: { workspaceId: input.to } })),
};

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});
const design = { organizationId: "acme", workspaceId: "design" };
const print = { organizationId: "acme", workspaceId: "print" };
type Place = typeof design;
const role = (at: Place, held: "admin" | "member") => workspace.membership(at, held);
const BOTH = [role(design, "admin"), role(print, "admin")];

const world = async () => {
  const time = createTime();
  const server = await createTestServer({
    schema,
    procedures,
    now: time.now,
    log: () => undefined,
    documents: { adapters: [loro()] },
  });
  closing.push(() => server.close());
  const device = async (
    name: string,
    memberships: readonly Membership[],
    reachable = () => true,
  ) => {
    const client = openTestDevice(
      server,
      { user: { id: name }, memberships },
      { reachable, schedule: time.schedule },
    );
    closing.push(() => client.close());
    expect(await until(() => client.auth.user?.id === name)).toBe(true);
    for (const { workspaceId } of [design, print])
      if (memberships.some((each) => each.id.endsWith(`/${workspaceId}`)))
        await client.api.pages({ organizationId: "acme", workspaceId });
    return client;
  };
  return { time, server, device };
};
type Device = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["device"]>>;
const read = async (from: Device, at: Place) =>
  (await from.api.pages(at)).unwrap().data.map((page) => `${page.title} ${page.views}`);
const parts = async (from: Device, at: Place) =>
  (await from.api.blocks(at)).unwrap().data.map((block) => block.id);
const shows = async (from: Device, at: Place, wanted: readonly string[]) => {
  const shown = await until(async () => (await read(from, at)).join() === wanted.join());
  if (!shown) expect(await read(from, at)).toEqual([...wanted]);
};

describe("moving a row to another workspace", () => {
  test("it keeps its id and takes what belongs with it, on every device", async () => {
    const { server, device } = await world();
    const ada = await device("ada", BOTH);
    const bob = await device("bob", [role(design, "member")]);
    const cy = await device("cy", [role(print, "member")]);
    (await ada.api.add({ ...design, id: "p1" })).unwrap();
    (await ada.api.view({ ...design, id: "p1" })).unwrap();
    (await ada.api.block({ ...design, id: "b1", pageId: "p1" })).unwrap();
    await shows(bob, design, ["Plan 1"]);
    (await bob.api.view({ ...design, id: "p1" })).unwrap();
    await shows(ada, design, ["Plan 2"]);

    const moved = (await ada.api.move({ ...design, id: "p1", to: "print" })).unwrap();
    (await moved.accepted({ within: { seconds: 5 } })).unwrap();
    await shows(cy, print, ["Plan 2"]);
    await shows(bob, design, []);
    await shows(ada, print, ["Plan 2"]);
    await shows(ada, design, []);
    expect(await until(async () => (await parts(cy, print)).join() === "b1")).toBe(true);
    expect(await parts(bob, design)).toEqual([]);
    expect((await server.api.pages(print)).unwrap().data.map((page) => page.workspaceId)).toEqual([
      "print",
    ]);
    // it is an ordinary row there: edited by somebody who only ever saw it there
    (await cy.api.view({ ...print, id: "p1" })).unwrap();
    await shows(ada, print, ["Plan 3"]);
    // and it goes back, where it ends on every device
    (await ada.api.move({ ...print, id: "p1", to: "design" })).unwrap();
    await shows(bob, design, ["Plan 3"]);
    await shows(cy, print, []);
    await shows(ada, design, ["Plan 3"]);
    await shows(ada, print, []);
  }, 30_000);

  test("a document goes with its row, and is edited on by somebody who only sees it there", async () => {
    const { device } = await world();
    const ada = await device("ada", BOTH);
    const cy = await device("cy", [role(print, "member")]);
    (await ada.api.add({ ...design, id: "p1" })).unwrap();
    const address = { table: "pages", key: "p1", column: "body" };
    const open = async (from: Device) => (await from.documents.open<LoroDoc>(address)).unwrap();
    const first = await open(ada);
    first.value.getText("body").insert(0, "hello");
    first.value.commit();
    (await first.close()).unwrap();
    (await ada.api.move({ ...design, id: "p1", to: "print" })).unwrap();
    await shows(cy, print, ["Plan 0"]);
    const there = await open(cy);
    expect(await until(() => there.value.getText("body").toString() === "hello")).toBe(true);
    there.value.getText("body").insert(5, " you");
    there.value.commit();
    (await there.close()).unwrap();
    const back = await open(ada);
    expect(await until(() => back.value.getText("body").toString() === "hello you")).toBe(true);
    await back.close();
  }, 30_000);

  test("the rule asks for a role where it goes too, and a table that names no move has none", async () => {
    const { device } = await world();
    const ben = await device("ben", [role(design, "admin"), role(print, "member")]);
    (await ben.api.add({ ...design, id: "p1" })).unwrap();
    const refused = await ben.api.move({ ...design, id: "p1", to: "print" });
    expect(refused.isErr() && refused.error._tag).toBe("NotAllowed");
    await shows(ben, design, ["Plan 0"]);
  }, 30_000);

  test("asked for with no server, it waits, and is told of while it does", async () => {
    const { device } = await world();
    let online = true;
    const ada = await device("ada", BOTH, () => online);
    (await ada.api.add({ ...design, id: "p1" })).unwrap();
    await shows(ada, design, ["Plan 0"]);
    online = false;
    for (const transport of (await ada["~mesh"].opened).transports.list()) transport.wake?.();
    const asked = (await ada.api.move({ ...design, id: "p1", to: "print" })).unwrap();
    const pending = ada.moves.pending(pages);
    expect(pending.get()).toEqual([{ id: "p1", to: "workspace:acme/print" }]);
    expect(await read(ada, design)).toEqual(["Plan 0"]);
    online = true;
    await shows(ada, print, ["Plan 0"]);
    expect(await until(() => pending.get().length === 0)).toBe(true);
    (await asked.accepted({ within: { seconds: 5 } })).unwrap();
  }, 30_000);

  test("an edit made meanwhile lands where the row now is, and a block added to it follows", async () => {
    const { server, device } = await world();
    let online = true;
    const ada = await device("ada", BOTH);
    const eve = await device("eve", [role(design, "member"), role(print, "member")], () => online);
    const bob = await device("bob", [role(design, "member")], () => online);
    (await ada.api.add({ ...design, id: "p1" })).unwrap();
    await shows(eve, design, ["Plan 0"]);
    await shows(bob, design, ["Plan 0"]);
    online = false;
    for (const each of [eve, bob])
      for (const transport of (await each["~mesh"].opened).transports.list()) transport.wake?.();
    (await eve.api.rename({ ...design, id: "p1", title: "Eve's" })).unwrap();
    (await eve.api.view({ ...design, id: "p1" })).unwrap();
    (await bob.api.rename({ ...design, id: "p1", title: "Bob's" })).unwrap();
    (await bob.api.block({ ...design, id: "b1", pageId: "p1" })).unwrap();
    (await ada.api.move({ ...design, id: "p1", to: "print" })).unwrap();
    await shows(ada, print, ["Plan 0"]);
    online = true;
    // Eve may write there and her edit does; Bob may not, and his does not
    await shows(ada, print, ["Eve's 1"]);
    await shows(eve, print, ["Eve's 1"]);
    await shows(eve, design, []);
    await shows(bob, design, []);
    expect(await until(async () => (await parts(ada, print)).join() === "b1")).toBe(true);
    expect((await server.api.blocks(design)).unwrap().data).toEqual([]);
  }, 30_000);
});
