import type { Membership } from "@syncmesh/schema";

import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

/**
 * The whole rule language on real devices (plan/api-redesign-rules.md): roles an app keeps as
 * data, what must be true of every row, an action no table carries, and one organization's rules
 * changed without a release.
 */
const invoices = sqliteTable("invoices", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  status: text().$type<"draft" | "approved">().notNull(),
  createdBy: text().notNull(),
  net: integer().notNull(),
  tax: integer().notNull(),
  total: integer().notNull(),
});
const organization = partition("organization", { roles: ranked("owner", "member") });

const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    invoices: {
      table: invoices,
      partition: organization,
      abilities: ["approve"],
      formerly: "bills",
      allow: ({ user, row, granted, can, and, or, eq: same, ne, unchanged, moves }) => ({
        read: granted,
        insert: and(granted, same(row.status, "draft"), same(row.createdBy, user.id)),
        update: and(
          granted,
          unchanged(row.createdBy),
          or(
            and(same(row.status, "draft"), same(row.createdBy, user.id), unchanged(row.status)),
            and(
              moves(row.status, { from: "draft", to: "approved" }),
              can.approve,
              ne(row.createdBy, user.id),
            ),
          ),
        ),
        delete: granted,
      }),
      check: ({ row, and, eq: same, gte, add }) =>
        and(gte(row.net, 0), same(row.total, add(row.net, row.tax))),
    },
  },
  actions: {
    exportReports: {
      partition: organization,
      input: z.object({ months: z.number() }),
      allow: ({ granted, input, and, lte }) => and(granted, lte(input.months, 12)),
    },
  },
});
const { query, mutation } = schema;

const id = z.object({ id: z.string() });
const procedures = {
  invoices: {
    list: query.partition(organization).handler(({ db }) => db.select().from(invoices)),
    draft: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), net: z.number(), total: z.number() }))
      .handler(async ({ db, input, user }) => {
        await db.insert(invoices).values({
          ...input,
          tax: input.net / 5,
          status: "draft",
          createdBy: user.id,
        });
      }),
    approve: mutation
      .partition(organization)
      .input(id)
      .handler(async ({ db, input }) => {
        await db.update(invoices).set({ status: "approved" }).where(eq(invoices.id, input.id));
      }),
    remove: mutation
      .partition(organization)
      .input(id)
      .handler(async ({ db, input }) => {
        await db.delete(invoices).where(eq(invoices.id, input.id));
      }),
  },
  reports: {
    export: mutation
      .performs(schema.actions.exportReports)
      .input(z.object({ months: z.number() }))
      .output(z.object({ url: z.string() }))
      .server(),
  },
};

const acme = { organizationId: "acme" };
const ada = { id: "ada", name: "Ada" };
const bob = { id: "bob", name: "Bob" };
const { only } = schema.abilities;
const holds = (abilities: readonly string[]): Membership =>
  organization.membership("acme", { abilities });
const writer = holds(only({ invoices: ["read", "insert", "update"] }));
const approver = holds(
  only({ invoices: ["read", "update", "approve"], actions: ["exportReports"] }),
);

const opened = async () => {
  const said: string[] = [];
  const server = await createTestServer({
    schema,
    procedures,
    handlers: { reports: { export: ({ user }) => ({ url: `/for/${user.id}` }) } },
    log: (entry) => void said.push(entry.message),
  });
  const device = (user: typeof ada, membership: Membership) =>
    createTestDevice(server, { user, membership });
  return { server, said, device };
};
type Device = Awaited<ReturnType<Awaited<ReturnType<typeof opened>>["device"]>>;
const statuses = async (device: Device) =>
  (await device.api.invoices.list(acme)).unwrap().data.map((each) => `${each.id}:${each.status}`);
const sees = (device: Device, status: string) =>
  until(async () => (await statuses(device)).includes(status));

describe("a role kept as data", () => {
  test("gives what its abilities name, on the device and on the server", async () => {
    const { device, server } = await opened();
    const [hers, his] = [await device(ada, writer), await device(bob, approver)];
    const drafted = { ...acme, id: "i1", net: 100, total: 120 };
    (await hers.api.invoices.draft(drafted)).unwrap();
    expect(await sees(his, "i1:draft")).toBe(true);

    // he may approve and not draft; she may draft and not approve, and neither may delete
    const refused = await his.api.invoices.draft({ ...drafted, id: "i2" });
    expect(refused.isErr() && refused.error).toMatchObject({
      _tag: "NotAllowed",
      rule: "the ability invoices.insert",
    });
    expect((await hers.api.invoices.approve.can({ ...acme, id: "i1" })).isErr()).toBe(true);
    expect((await his.api.invoices.remove.can({ ...acme, id: "i1" })).isErr()).toBe(true);
    const approved = (await his.api.invoices.approve({ ...acme, id: "i1" })).unwrap();
    expect((await approved.accepted({ within: { seconds: 5 } })).isOk()).toBe(true);
    expect(await sees(hers, "i1:approved")).toBe(true);
    await server.close();
  });

  test("an old table name is read as the new one, and an unknown one gives nothing", async () => {
    const { device, server, said } = await opened();
    const hers = await device(ada, holds(["bills.read", "bills.insert", "wards.read"]));
    expect((await hers.api.invoices.draft({ ...acme, id: "i1", net: 5, total: 6 })).isOk()).toBe(
      true,
    );
    expect(said.filter((each) => each.includes("bills.read"))).toHaveLength(1);
    expect(said.some((each) => each.includes("wards.read, which is not in the schema"))).toBe(true);
    await server.close();
  });
});

describe("what is true of every row", () => {
  test("refuses a member and the server alike, in the check's own words", async () => {
    const { device, server } = await opened();
    const hers = await device(ada, writer);
    const wrong = await hers.api.invoices.draft({ ...acme, id: "i1", net: 100, total: 1 });
    expect(wrong.isErr() && wrong.error).toMatchObject({
      _tag: "Invalid",
      rule: "eq(row.total, add(row.net, row.tax))",
    });
    // a job that writes as Bob is held to it as Bob is
    const byJob = await server
      .as(ada)
      .invoices.draft({ ...acme, id: "i2", net: -100, total: -120 });
    expect(byJob.isErr() && byJob.error._tag).toBe("Invalid");
    await server.close();
  });
});

describe("an action that writes no row", () => {
  test("is judged on the server, and answered by a device without asking it", async () => {
    const { device, server } = await opened();
    const [hers, his] = [await device(ada, writer), await device(bob, approver)];
    const year = { ...acme, months: 12 };
    expect((await his.api.reports.export.can(year)).isOk()).toBe(true);
    expect((await his.api.reports.export.can({ ...acme, months: 13 })).isErr()).toBe(true);
    expect((await hers.api.reports.export.can(year)).isErr()).toBe(true);
    expect((await his.api.reports.export(year)).unwrap()).toEqual({ url: "/for/bob" });
    const refused = await hers.api.reports.export(year);
    expect(refused.isErr() && refused.error).toMatchObject({
      _tag: "NotAllowed",
      rule: "the ability actions.exportReports",
    });
    await server.close();
  });
});

describe("rules published for one organization", () => {
  test("bind its devices as they arrive, and leave every other rule as the app ships it", async () => {
    const { device, server } = await opened();
    const hers = await device(ada, writer);
    const drafts = { ...acme, net: 100, total: 120 };
    (await hers.api.invoices.draft({ ...drafts, id: "i1" })).unwrap();
    (
      await server.rules.set(organization.withId("acme"), {
        invoices: { insert: ({ never }) => never },
      })
    ).unwrap();
    expect(
      await until(async () => (await hers.api.invoices.draft.can({ ...drafts, id: "i2" })).isErr()),
    ).toBe(true);
    expect(await statuses(hers)).toEqual(["i1:draft"]);
    // an admin's editor saves rules as data, and they are published the same way
    const saved = schema.parseRules({ invoices: { $default: { kind: "deny" } } });
    expect((await server.rules.set(organization.withId("acme"), saved.unwrap())).isOk()).toBe(true);
    expect(await until(async () => (await statuses(hers)).length === 0)).toBe(true);
    await server.close();
  });
});
