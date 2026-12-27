import type { LoroDoc } from "loro-crdt";
import type { FileRef } from "syncmesh";

import { ble, openClient } from "@syncmesh/procedures/device";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { blob, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { syncSchema } from "syncmesh";
import { loro } from "syncmesh/loro";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";
import { schema, site } from "./groups-schema.js";
import { meet, phone, procedures, quiet, sees, storage, vault } from "./groups-world.js";

/** A group that started without a server gains one: its owner's phone hands its rows over. */
setDefaultTimeout(20_000);

/** Ada's group with Ben in it, a note of each, and the id the group knows each by. */
const crew = async () => {
  const [ada, ben] = [phone(), phone()];
  const group = (await ada.access.create(site, { name: "Depot" })).unwrap();
  (await ben.access.accept((await ada.access.invite(group, { role: "member" })).unwrap())).unwrap();
  (await ada.api.add({ id: "a1" })).unwrap();
  (await ben.api.add({ id: "b1" })).unwrap();
  await meet(ada, ben);
  expect(await sees(ada, "b1")).toBe(true);
  const known = { ada: ada.auth.user?.id ?? "", ben: ben.auth.user?.id ?? "" };
  return { ada, ben, group, known };
};
const into = site.withId("hq");

describe("a group's rows on a server", () => {
  test("are its own, in the partition named, under the names its people have there", async () => {
    const { ada, ben, group, known } = await crew();
    const server = await createTestServer({ schema, procedures });
    // only an owner's phone hands a group over
    expect((await ben.access.export(group)).isErr()).toBe(true);
    const first = (await ada.access.export(group)).unwrap();
    const taken = (
      await server.importGroup(first, { into, users: { [known.ben]: "ben" } })
    ).unwrap();
    expect(taken).toMatchObject({ name: "Depot", rows: 2, skipped: [], unnamed: [known.ada] });

    const device = await createTestDevice(server, {
      user: { id: "ben" },
      membership: site.membership("hq", "member"),
    });
    const listed = async () => (await device.api.list({ siteId: "hq" })).unwrap().data;
    expect(await until(async () => (await listed()).length === 2)).toBe(true);
    const rows = await listed();
    expect(rows.map(({ id, authorId }) => [id, authorId]).sort()).toEqual([
      ["a1", known.ada],
      ["b1", "ben"],
    ]);

    // the group went on meanwhile, and so did the server
    (await server.api.remove({ siteId: "hq", id: "b1" })).unwrap();
    (await ada.api.add({ id: "a2" })).unwrap();
    const later = (await ada.access.export(group)).unwrap();
    const again = (
      await server.importGroup(later, { into, users: { [known.ben]: "ben" } })
    ).unwrap();
    expect(again.rows).toBe(1);
    const now = (await server.api.list({ siteId: "hq" })).unwrap().data;
    expect(now.map(({ id }) => id).sort()).toEqual(["a1", "a2"]);

    // a copy from before is not taken over a later one, nor into another partition
    const refused = async (bytes: Uint8Array, place = into) =>
      (await server.importGroup(bytes, { into: place, users: {} })).isErr();
    expect(await refused(first)).toBe(true);
    expect(await refused(later, site.withId("elsewhere"))).toBe(true);
    // and one that somebody changed is nobody's
    const changed = Uint8Array.from(later);
    changed[changed.length >> 1] = (changed[changed.length >> 1] ?? 0) ^ 1;
    expect(await refused(changed)).toBe(true);
    await Promise.all([ada.close(), ben.close(), device.close()]);
    await server.close();
  });
});

const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  siteId: text().notNull(),
  authorId: text().notNull(),
  views: integer().notNull(),
  photo: text({ mode: "json" }).$type<FileRef>(),
  body: blob({ mode: "buffer" }),
});
const paged = syncSchema({
  tables: {
    pages: {
      table: pages,
      partition: site,
      merge: { views: "counter", body: loro() },
      files: { photo: { accept: ["image/*"] } },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const paging = {
  list: paged.query.partition(site).handler(({ db }) => db.select().from(pages)),
  add: paged.mutation
    .partition(site)
    .input(z.object({ id: z.string() }))
    .handler(async ({ db, input, user }) => {
      const photo = { hash: "ab".repeat(32), size: 10, type: "image/png" };
      await db.insert(pages).values({ id: input.id, authorId: user.id, views: 2, photo });
    }),
  view: paged.mutation
    .partition(site)
    .input(z.object({ id: z.string() }))
    .handler(async ({ db, input }) => {
      await db
        .update(pages)
        .set({ views: sql`${pages.views} + 1` })
        .where(eq(pages.id, input.id));
    }),
};
const documents = { adapters: [loro()] };

test("a document and a counter come over as they stood, and a file is named", async () => {
  const given = { ...quiet, schema: paged, procedures: paging, documents, transports: [ble()] };
  const ada = openClient({ ...given, storage: storage() }, vault);
  const group = (await ada.access.create(site, { name: "Depot" })).unwrap();
  (await ada.api.add({ id: "p1" })).unwrap();
  (await ada.api.view({ id: "p1" })).unwrap();
  const address = { table: "pages", key: "p1", column: "body" };
  const body = (await ada.documents.open<LoroDoc>(address)).unwrap();
  body.value.getText("body").insert(0, "hello");
  body.value.commit();
  (await body.close()).unwrap();

  const server = await createTestServer({ schema: paged, procedures: paging, documents });
  const users = { [ada.auth.user?.id ?? ""]: "ada" };
  const bring = async () =>
    (await server.importGroup((await ada.access.export(group)).unwrap(), { into, users })).unwrap();
  expect(await bring()).toMatchObject({
    rows: 1,
    documents: 1,
    skipped: [],
    unnamed: [],
    files: [{ type: "image/png" }],
  });
  const read = async () => (await server.api.list({ siteId: "hq" })).unwrap().data;
  expect(await read()).toMatchObject([{ id: "p1", authorId: "ada", views: 3 }]);
  // a later copy brings the counter's new total
  (await ada.api.view({ id: "p1" })).unwrap();
  expect(await bring()).toMatchObject({ rows: 1, documents: 0 });
  expect(await read()).toMatchObject([{ views: 4 }]);

  const device = await createTestDevice(server, {
    user: { id: "ada" },
    membership: site.membership("hq", "member"),
  });
  expect(
    await until(async () => (await device.api.list({ siteId: "hq" })).unwrap().data.length === 1),
  ).toBe(true);
  const there = (await device.documents.open<LoroDoc>(address)).unwrap();
  expect(await until(() => there.value.getText("body").toString() === "hello")).toBe(true);
  (await there.close()).unwrap();
  await Promise.all([ada.close(), device.close()]);
  await server.close();
});

test("a client with a server does not open over the group's own copy", async () => {
  const kept = storage();
  const ada = phone(kept);
  (await ada.access.create(site, { name: "Depot" })).unwrap();
  await ada.close();
  const late = openClient({ ...quiet, storage: kept, url: "http://localhost:1/sync" }, vault);
  const why = await late["~mesh"].opened.then(
    () => "",
    (cause: unknown) => String(cause),
  );
  expect(why).toContain("server.importGroup");
  await late.close();
});
