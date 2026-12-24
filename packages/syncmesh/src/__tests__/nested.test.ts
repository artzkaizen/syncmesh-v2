import type { Membership } from "@syncmesh/schema";

import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

/**
 * Workspaces inside organizations (plan/api-redesign.md, 5.2 and 15.8): each syncs on its own, a
 * device holds the ones its person is in, and a role in the organization may be one in all of them.
 */
const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  workspaceId: text().notNull(),
  title: text().notNull(),
});
const notices = sqliteTable("notices", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("owner", "admin", "member") });
const workspace = partition("workspace", {
  within: organization,
  inherit: { owner: "owner", admin: "admin" },
});

const schema = syncSchema({
  tables: {
    pages: {
      table: pages,
      partition: workspace,
      allow: ({ user, or }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: or(user.role("owner"), user.role(organization, "admin")),
      }),
    },
    notices: {
      table: notices,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("admin") }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  pages: {
    list: query.partition(workspace).handler(({ db }) => db.select().from(pages)),
    everywhere: query.partition(organization).handler(({ db }) => db.select().from(pages)),
    add: mutation
      .partition(workspace)
      .input(z.object({ id: z.string(), title: z.string() }))
      .output(z.object({ in: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(pages).values({ id: input.id, title: input.title });
        return { in: `${input.organizationId}/${input.workspaceId}` };
      }),
    remove: mutation
      .partition(workspace)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(pages).where(eq(pages.id, input.id));
      }),
  },
};

const inOrg = (role: "owner" | "admin" | "member") => organization.membership("acme", role);
const inSpace = (workspaceId: string) =>
  workspace.membership({ organizationId: "acme", workspaceId });

const start = () => createTestServer({ schema, procedures, log: () => undefined });
type Server = Awaited<ReturnType<typeof start>>;
const person = (server: Server, id: string, memberships: readonly Membership[]) =>
  createTestDevice(server, { user: { id }, memberships });
type Device = Awaited<ReturnType<typeof person>>;
const titles = async (device: Pick<Device, "api">, workspaceId: string) =>
  (await device.api.pages.list({ workspaceId })).unwrap().data.map((page) => page.title);
const sees = (device: Pick<Device, "api">, workspaceId: string, title: string) =>
  until(async () => (await titles(device, workspaceId)).includes(title));

describe("a workspace inside an organization", () => {
  test("reaches the people in it and nobody else, named by its own id alone", async () => {
    const server = await start();
    const ada = await person(server, "ada", [inOrg("member"), inSpace("design"), inSpace("sales")]);
    const bob = await person(server, "bob", [inOrg("member"), inSpace("design")]);
    const added = (
      await ada.api.pages.add({ workspaceId: "design", id: "p1", title: "Logo" })
    ).unwrap();
    // syncmesh knows which organization the workspace is in, and fills both columns
    expect(added.data).toEqual({ in: "acme/design" });
    expect(added.partition).toEqual({ organizationId: "acme", workspaceId: "design" });
    expect(added.changes[0]?.row).toMatchObject({ id: "p1", title: "Logo" });
    (await ada.api.pages.add({ workspaceId: "sales", id: "p2", title: "Prices" })).unwrap();

    expect(await sees(bob, "design", "Logo")).toBe(true);
    // Bob is in the organization and not in sales: its rows never reach his device
    await server.settled();
    const { engine } = await bob["~mesh"].opened;
    const held = engine.state().get(schema.tables.pages.name);
    expect([...(held?.keys() ?? [])].map(String)).toEqual(["p1"]);
    const refused = await bob.api.pages.add({
      organizationId: "acme",
      workspaceId: "sales",
      id: "p3",
      title: "x",
    });
    expect(refused.isErr()).toBe(true);
    await server.close();
  });

  test("a query about the organization reads across the workspaces its person is in", async () => {
    const server = await start();
    const ada = await person(server, "ada", [inOrg("member"), inSpace("design"), inSpace("sales")]);
    (await ada.api.pages.add({ workspaceId: "design", id: "p1", title: "Logo" })).unwrap();
    (await ada.api.pages.add({ workspaceId: "sales", id: "p2", title: "Prices" })).unwrap();
    const all = (await ada.api.pages.everywhere({ organizationId: "acme" })).unwrap().data;
    expect(all.map((page) => `${page.workspaceId}: ${page.title}`).toSorted()).toEqual([
      "design: Logo",
      "sales: Prices",
    ]);
    // the server answers a caller of the same query with the same rows, and no others
    await server.settled();
    const asBob = await person(server, "bob", [inOrg("member"), inSpace("design")]);
    expect(await sees(asBob, "design", "Logo")).toBe(true);
    const his = await server.as({ id: "bob" }).pages.everywhere({ organizationId: "acme" });
    expect(his.unwrap().data.map((page) => page.title)).toEqual(["Logo"]);
    await server.close();
  });

  test("an admin of the organization is in every workspace, and holds the ones they open", async () => {
    const server = await start();
    const ada = await person(server, "ada", [inOrg("member"), inSpace("design")]);
    const root = await person(server, "root", [inOrg("admin")]);
    (await ada.api.pages.add({ workspaceId: "design", id: "p1", title: "Logo" })).unwrap();
    await server.settled();
    const { engine, transports } = await root["~mesh"].opened;
    const about = { organizationId: "acme", workspaceId: "design" };
    expect(transports.list().some(({ name }) => name.includes("workspace"))).toBe(false);
    expect(engine.state().get(schema.tables.pages.name)?.size ?? 0).toBe(0);

    await root.keep(workspace.withId(about));
    expect(await sees(root, "design", "Logo")).toBe(true);
    // the rule asks for their role in the organization by name
    expect((await ada.api.pages.remove.can({ workspaceId: "design", id: "p1" })).isErr()).toBe(
      true,
    );
    const removed = (await root.api.pages.remove({ workspaceId: "design", id: "p1" })).unwrap();
    expect((await removed.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    expect(await until(async () => (await titles(ada, "design")).length === 0)).toBe(true);

    await root.release(workspace.withId(about));
    expect(
      await until(() => !transports.list().some(({ name }) => name.includes("workspace"))),
    ).toBe(true);
    await server.close();
  });

  test("a workspace an admin makes is theirs to work in at once, before the server has heard of it", async () => {
    const server = await start();
    const root = await person(server, "root", [inOrg("admin")]);
    const about = { organizationId: "acme", workspaceId: "brand-new" };
    const added = (await root.api.pages.add({ ...about, id: "p1", title: "First" })).unwrap();
    expect((await added.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    const ada = await person(server, "ada", [inOrg("member"), inSpace("brand-new")]);
    expect(await sees(ada, "brand-new", "First")).toBe(true);
    await server.close();
  });

  test("leaving the organization ends every workspace in it", async () => {
    const server = await start();
    const root = await person(server, "root", [inOrg("admin")]);
    const ada = await person(server, "ada", [inOrg("member"), inSpace("design")]);
    const about = { organizationId: "acme", workspaceId: "design" };
    (await root.api.pages.add({ ...about, id: "p1", title: "Logo" })).unwrap();
    expect(await sees(ada, "design", "Logo")).toBe(true);
    server["~testing"].members.forEach((each, token) => {
      if (each.user.id === "root")
        server["~testing"].members.set(token, { user: each.user, memberships: [] });
    });
    await server.access.refresh("root");
    expect(
      await until(async () =>
        (await root.api.pages.add.can({ ...about, id: "p2", title: "x" })).isErr(),
      ),
    ).toBe(true);
    await server.close();
  });
});
