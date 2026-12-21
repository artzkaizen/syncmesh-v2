import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { deviceOnly, partition, personal, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const bookmarks = sqliteTable("bookmarks", {
  id: text().primaryKey(),
  // an ordinary column, filled by syncmesh: whose row it is
  userId: text().notNull(),
  url: text().notNull(),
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
    // one person's own, on each of their devices
    bookmarks: { table: bookmarks, partition: personal },
    // this device's alone
    drafts: { table: drafts, partition: deviceOnly },
  },
});

const { query, mutation } = schema;
const procedures = {
  bookmarks: {
    list: query.handler(({ db }) => db.select().from(bookmarks).orderBy(bookmarks.id)),
    add: mutation
      .input(z.object({ id: z.string(), url: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(bookmarks).values(input);
      }),
  },
  drafts: {
    list: query.handler(({ db }) => db.select().from(drafts).orderBy(drafts.id)),
    add: mutation
      .input(z.object({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(drafts).values(input);
      }),
  },
};

const ada = { id: "ada", name: "Ada" };
const ben = { id: "ben", name: "Ben" };
const member = organization.membership("acme", "member");

describe("a table in `personal`", () => {
  test("is the caller's own: written with no id, and held by each of their devices and nobody else's", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    const laptop = await createTestDevice(server, { user: ada, membership: member });
    const bens = await createTestDevice(server, { user: ben, membership: member });

    const written = await phone.api.bookmarks.add({ id: "b1", url: "https://example.com" });
    expect(written.isErr() ? written.error : "written").toBe("written");
    expect(written.unwrap().partition).toEqual({});
    await server.settled();
    const onLaptop = async () => (await laptop.api.bookmarks.list()).unwrap();
    expect(await until(async () => (await onLaptop()).data.length === 1)).toBe(true);
    expect(await onLaptop()).toEqual({
      data: [{ id: "b1", userId: "ada", url: "https://example.com" }],
      answered: "settled",
    });
    // another person on the same server never holds it, and their own is their own
    (await bens.api.bookmarks.add({ id: "b2", url: "https://ben.example" })).unwrap();
    await server.settled();
    expect((await bens.api.bookmarks.list()).unwrap().data).toEqual([
      { id: "b2", userId: "ben", url: "https://ben.example" },
    ]);
    expect((await phone.api.bookmarks.list()).unwrap().data).toEqual([
      { id: "b1", userId: "ada", url: "https://example.com" },
    ]);
    await phone.close();
    await laptop.close();
    await bens.close();
    await server.close();
  });

  test("with nobody signed in there is nobody to write as, and nobody's rows to read", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    (await phone.api.bookmarks.add({ id: "b0", url: "https://ada.example" })).unwrap();
    await server.settled();
    await phone.auth.signOut();
    const written = await phone.api.bookmarks.add({ id: "b1", url: "https://example.com" });
    expect(written.isErr() && written.error._tag).toBe("SignedOut");
    // and nobody reads what is somebody's own
    expect((await phone.api.bookmarks.list()).unwrap().data).toEqual([]);
    await phone.close();
    await server.close();
  });

  test("a revoked user's own is not signed to a device they sign in on afterwards", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    (await phone.api.bookmarks.add({ id: "b1", url: "https://example.com" })).unwrap();
    await server.settled();
    (await server.access.revoke("ada")).unwrap();

    const window = await createTestDevice(server, { user: ada, membership: member });
    expect(await until(() => window.status.get().state === "signed-out")).toBe(true);
    const key = (await window["~mesh"].opened).engine.peerId;
    expect(server.$mesh.grants.latest(key)?.partitions).toEqual([]);
    expect((await window.api.bookmarks.list()).unwrap().data).toEqual([]);
    // somebody else's own is theirs as before
    const bens = await createTestDevice(server, { user: ben, membership: member });
    (await bens.api.bookmarks.add({ id: "b2", url: "https://ben.example" })).unwrap();
    await server.settled();
    expect((await bens.api.bookmarks.list()).unwrap().data).toHaveLength(1);
    await phone.close();
    await window.close();
    await bens.close();
    await server.close();
  });

  test(".partition(personal) is refused where it is written, with what to write instead", () => {
    expect(() => query.partition(personal)).toThrow("needs no .partition line");
  });
});

describe("a table in `deviceOnly`", () => {
  test("is written and read on this device, and never reaches the server or another device", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    const laptop = await createTestDevice(server, { user: ada, membership: member });
    (await phone.api.drafts.add({ id: "d1", body: "half a thought" })).unwrap();
    await server.settled();
    expect((await phone.api.drafts.list()).unwrap().data).toEqual([
      { id: "d1", body: "half a thought" },
    ]);
    expect((await laptop.api.drafts.list()).unwrap().data).toEqual([]);
    expect((await phone.writes.unsent()).unwrap()).toEqual([]);
    await phone.close();
    await laptop.close();
    await server.close();
  });
});
