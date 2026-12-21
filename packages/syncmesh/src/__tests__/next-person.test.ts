import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { deviceOnly, partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const drafts = sqliteTable("drafts", { id: text().primaryKey(), body: text().notNull() });
const organization = partition("organization", { roles: ranked("server", "member") });
const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
    drafts: { table: drafts, partition: deviceOnly },
  },
});
const { query, mutation } = schema;
const written = z.object({ id: z.string(), body: z.string() });
const procedures = {
  notes: {
    list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
    add: mutation
      .partition(organization)
      .input(written)
      .handler(async ({ db, input }) => {
        await db.insert(notes).values(input);
      }),
  },
  drafts: {
    list: query.handler(({ db }) => db.select().from(drafts)),
    add: mutation.input(written).handler(async ({ db, input }) => {
      await db.insert(drafts).values(input);
    }),
  },
};

const ada = { id: "ada", name: "Ada" };
const eve = { id: "eve", name: "Eve" };
const acme = { organizationId: "acme" };

describe("the next person on a device (plan/api-redesign.md, H24)", () => {
  test("reads none of the last person's rows, and the last person finds theirs when they return", async () => {
    const server = await createTestServer({ schema, procedures });
    const { members } = server["~testing"];
    const tablet = await createTestDevice(server, {
      user: ada,
      membership: organization.membership("acme", "member"),
    });
    const [session] = members.keys();
    if (session === undefined) throw new Error("the tablet has no session");
    const hers = members.get(session);
    (await tablet.api.notes.add({ ...acme, id: "n1", body: "Ada's note" })).unwrap();
    (await tablet.api.drafts.add({ id: "d1", body: "Ada's draft" })).unwrap();
    await server.settled();
    // and one she wrote that the server never took
    const offline = (await tablet["~mesh"].opened).engine.peerId;

    // Ada signs out: nobody is signed in, and nobody reads anybody's rows
    members.delete(session);
    await tablet.auth.refresh();
    expect(await until(() => tablet.status.get().state === "signed-out")).toBe(true);
    expect(tablet.auth.user).toBeUndefined();
    const nobodys = await tablet.api.notes.list(acme);
    expect(nobodys.isErr() && nobodys.error._tag).toBe("SignedOut");
    expect((await tablet.api.drafts.list()).unwrap().data).toEqual([]);

    // Eve signs in on the same tablet: a member of another organization only
    members.set(session, { user: eve, membership: organization.membership("globex", "member") });
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "eve")).toBe(true);
    expect(await until(() => tablet.status.get().state === "up-to-date")).toBe(true);
    expect((await tablet.api.notes.list(acme)).unwrap().data).toEqual([]);
    expect((await tablet.api.drafts.list()).unwrap().data).toEqual([]);
    // her own copy, under her own key: what she writes is hers
    expect((await tablet["~mesh"].opened).engine.peerId).not.toBe(offline);
    (await tablet.api.drafts.add({ id: "d2", body: "Eve's draft" })).unwrap();
    (await tablet.api.notes.add({ organizationId: "globex", id: "g1", body: "Eve's" })).unwrap();
    await server.settled();

    // Ada comes back: her copy is as she left it, and Eve's is not in it
    if (hers !== undefined) members.set(session, hers);
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "ada")).toBe(true);
    expect((await tablet["~mesh"].opened).engine.peerId).toBe(offline);
    expect((await tablet.api.drafts.list()).unwrap().data).toEqual([
      { id: "d1", body: "Ada's draft" },
    ]);
    expect(await until(() => tablet.status.get().state === "up-to-date")).toBe(true);
    expect((await tablet.api.notes.list(acme)).unwrap().data).toMatchObject([{ id: "n1" }]);
    expect((await tablet.api.notes.list({ organizationId: "globex" })).unwrap().data).toEqual([]);
    await tablet.close();
    await server.close();
  });

  test("what a person had not sent when they signed out is still theirs to send when they return", async () => {
    const server = await createTestServer({ schema, procedures });
    const { members } = server["~testing"];
    let online = true;
    const { openTestDevice } = await import("../test-device.js");
    const tablet = openTestDevice(
      server,
      { user: ada, membership: organization.membership("acme", "member") },
      { reachable: () => online },
    );
    expect(await until(() => tablet.status.get().state === "up-to-date")).toBe(true);
    const [session] = members.keys();
    if (session === undefined) throw new Error("the tablet has no session");
    const hers = members.get(session);
    online = false;
    for (const link of (await tablet["~mesh"].opened).transports.list()) link.wake?.();
    (await tablet.api.notes.add({ ...acme, id: "unsent", body: "written offline" })).unwrap();
    expect((await tablet.writes.unsent()).unwrap().map((write) => write.procedure)).toEqual([
      "notes.add",
    ]);
    // she signs out on the device, with no server in reach, and somebody else's turn begins
    await tablet.auth.signOut();
    expect(tablet.status.get().state).toBe("signed-out");
    expect((await tablet.writes.unsent()).unwrap()).toEqual([]);

    online = true;
    members.set(session, { user: eve, membership: organization.membership("globex", "member") });
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "eve")).toBe(true);
    if (hers !== undefined) members.set(session, hers);
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "ada")).toBe(true);
    // her copy still holds it, and now it goes
    await server.settled();
    const onServer = await server.$mesh.query?.('select "id" from "notes" order by "id"');
    expect(onServer).toEqual([["unsent"]]);
    await tablet.close();
    await server.close();
  });
});
