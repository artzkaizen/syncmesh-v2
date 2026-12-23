import type { AuthUser } from "@syncmesh/procedures";

import { describe, expect, test } from "bun:test";
import { pgTable, text } from "drizzle-orm/pg-core";
import { columns, partition, ranked, syncSchema, writeStatus } from "syncmesh";
import { createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";
import { until } from "./fixtures.js";

/** `sync: writeStatus(notes)` beside a row's own columns (plan/api-redesign.md, 5.7). */
const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("editor", "viewer") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("viewer"), write: user.role("editor") }),
    },
  },
});
const procedures = {
  list: schema.query.partition(organization).handler(({ db }) =>
    db
      .select({ ...columns(notes), sync: writeStatus(notes) })
      .from(notes)
      .orderBy(notes.id),
  ),
  add: schema.mutation
    .partition(organization)
    .input(z.object({ id: z.string(), body: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values({ id: input.id, body: input.body });
    }),
};
const acme = { organizationId: "acme" };
const member = (id: string, role: "editor" | "viewer" = "editor") => ({
  user: { id } satisfies AuthUser,
  membership: organization.membership("acme", role),
});

describe("the status of the last write to a row", () => {
  test("not-reached while offline, then accepted, in a query that is live", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    let online = true;
    const phone = openTestDevice(server, member("ada"), { reachable: () => online });
    await phone["~mesh"].opened;
    await phone.auth.refresh();
    const said: string[] = [];
    const live = phone.api.list(acme)["~mesh"].live();
    const read = () => (live.data() ?? []).map((note) => note.sync.server).join();
    live.subscribe(() => void said.push(read()));
    online = false;
    (await phone.api.add({ ...acme, id: "n1", body: "one" })).unwrap();
    const now = (await phone.api.list(acme)).unwrap().data;
    expect(now).toEqual([{ id: "n1", body: "one", ...acme, sync: { server: "not-reached" } }]);
    expect(await until(() => read() === "not-reached")).toBe(true);
    online = true;
    await phone.auth.refresh();
    expect(await until(() => read() === "accepted")).toBe(true);
    live.release();
    await phone.close();
    await server.close();
  });

  test("a row somebody else wrote is accepted, and so is every row on the server", async () => {
    const server = await createTestServer({ schema, procedures, log: () => undefined });
    const phone = openTestDevice(server, member("ada"));
    const tablet = openTestDevice(server, member("ben"));
    for (const each of [phone, tablet]) {
      await each["~mesh"].opened;
      await each.auth.refresh();
    }
    (await phone.api.add({ ...acme, id: "n1", body: "one" })).unwrap();
    const status = async () => (await tablet.api.list(acme)).unwrap().data.map((note) => note.sync);
    expect(await until(async () => (await status()).length === 1)).toBe(true);
    expect(await status()).toEqual([{ server: "accepted" }]);
    const caller = {
      account: "ada",
      partitions: ["organization:acme"],
      roles: { "organization:acme": "editor" },
    };
    expect(
      await server.call("list", acme, { caller: { ...caller, role: "editor" } }),
    ).toMatchObject({
      outcome: "answered",
      data: [{ id: "n1", sync: { server: "accepted" } }],
    });
    for (const each of [phone, tablet, server]) await each.close();
  });
});
