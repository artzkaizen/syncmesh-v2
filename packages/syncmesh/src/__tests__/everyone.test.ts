import { serverApi } from "@syncmesh/procedures/internal";
import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { everyone, partition, personal, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const catalogue = sqliteTable("catalogue", { id: text().primaryKey(), label: text().notNull() });
const bookmarks = sqliteTable("bookmarks", {
  id: text().primaryKey(),
  userId: text().notNull(),
  url: text().notNull(),
});
const organization = partition("organization", { roles: ranked("server", "member") });

const entry = z.object({ id: z.string(), label: z.string() });
const ada = { id: "ada", name: "Ada" };
const ben = { id: "ben", name: "Ben" };
const member = organization.membership("acme", "member");

/** The partitions the server's own node's access names. */
const serves = (server: {
  readonly $mesh: {
    readonly engine: { readonly peerId: string };
    readonly grants: {
      readonly latest: (device: never) => { readonly partitions: readonly string[] } | undefined;
    };
  };
}): readonly string[] =>
  // SAFETY: the server's own device id, handed back to the registry it came from
  server.$mesh.grants.latest(server.$mesh.engine.peerId as never)?.partitions ?? [];

describe("a table in `everyone`, in a schema with no table that is anybody's own", () => {
  const schema = syncSchema({
    user: z.object({ name: z.string() }),
    tables: {
      notes: {
        table: notes,
        partition: organization,
        allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
      },
      // every device holds it, and the server writes it
      catalogue: { table: catalogue, partition: everyone },
    },
  });
  const { query, mutation } = schema;
  const procedures = {
    catalogue: {
      list: query.handler(({ db }) => db.select().from(catalogue).orderBy(catalogue.id)),
      add: mutation.input(entry).handler(async ({ db, input }) => {
        await db.insert(catalogue).values(input);
      }),
    },
  };

  test("is written by `server.api`, read by every device, and written by none of them", async () => {
    const server = await createTestServer({ schema, procedures });
    const api = serverApi(server.$mesh, procedures, server);
    const written = await api.catalogue.add({ id: "c1", label: "one" });
    expect(written.isErr() ? written.error.message : "written").toBe("written");
    expect((await api.catalogue.add.can({ id: "c2", label: "two" })).isOk()).toBe(true);

    const phone = await createTestDevice(server, { user: ada, membership: member });
    const read = async () => (await phone.api.catalogue.list()).unwrap();
    expect(await until(async () => (await read()).data.length === 1)).toBe(true);
    expect(await read()).toEqual({ data: [{ id: "c1", label: "one" }], answered: "settled" });
    // a row the server adds later arrives too
    (await api.catalogue.add({ id: "c2", label: "two" })).unwrap();
    expect(await until(async () => (await read()).data.length === 2)).toBe(true);

    const theirs = await phone.api.catalogue.add({ id: "c9", label: "a device's" });
    expect(theirs.isErr() && theirs.error._tag).toBe("NotAllowed");
    expect((await phone.api.catalogue.add.can({ id: "c9", label: "x" })).isErr()).toBe(true);
    await phone.close();
    await server.close();
  });
});

describe("a table in `everyone`, beside a table that is each person's own", () => {
  const schema = syncSchema({
    user: z.object({ name: z.string() }),
    tables: {
      notes: {
        table: notes,
        partition: organization,
        allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
      },
      catalogue: { table: catalogue, partition: everyone },
      bookmarks: { table: bookmarks, partition: personal },
    },
  });
  const { query, mutation } = schema;
  const procedures = {
    catalogue: {
      list: query.handler(({ db }) => db.select().from(catalogue).orderBy(catalogue.id)),
      add: mutation.input(entry).handler(async ({ db, input }) => {
        await db.insert(catalogue).values(input);
      }),
      // the body lives on the server, and is in no partition
      publish: mutation
        .input(entry)
        .output(z.object({ mine: z.number(), all: z.number() }))
        .server(),
      smuggle: mutation.input(entry).output(z.object({})).server(),
    },
    bookmarks: {
      list: query.handler(({ db }) => db.select().from(bookmarks).orderBy(bookmarks.id)),
      add: mutation
        .input(z.object({ id: z.string(), url: z.string() }))
        .handler(async ({ db, input }) => {
          await db.insert(bookmarks).values(input);
        }),
    },
  };
  const start = () =>
    createTestServer({
      schema,
      procedures,
      log: () => undefined,
      handlers: {
        catalogue: {
          // `database` is the whole database; `db` is the caller's
          publish: async ({ input, db, database }) => {
            await database.insert(catalogue).values(input);
            const mine = await db.select().from(bookmarks);
            const all = await database.select().from(bookmarks);
            return { mine: mine.length, all: all.length };
          },
          // a caller's own handle does not write what only the server writes
          smuggle: async ({ input, db }) => {
            await db.insert(catalogue).values(input);
            return {};
          },
        },
      },
    });

  test("a query in no partition reads it on a device, and the device's own rows beside it", async () => {
    const server = await start();
    const api = serverApi(server.$mesh, procedures, server);
    (await api.catalogue.add({ id: "c1", label: "one" })).unwrap();
    const phone = await createTestDevice(server, { user: ada, membership: member });
    (await phone.api.bookmarks.add({ id: "b1", url: "https://ada.example" })).unwrap();
    await server.settled();
    const read = async () => (await phone.api.catalogue.list()).unwrap();
    expect(await until(async () => (await read()).data.length === 1)).toBe(true);
    expect((await read()).data).toEqual([{ id: "c1", label: "one" }]);
    expect((await phone.api.bookmarks.list()).unwrap().data).toMatchObject([{ id: "b1" }]);
    // the server's own node is no person: what it writes in no partition is filed under none
    expect(serves(server).filter((key) => key.startsWith("user:"))).toEqual(["user:ada"]);
    await phone.close();
    await server.close();
  });

  test("a `.server()` body in no partition is handed the whole database, and the server gains no partition of its own", async () => {
    const server = await start();
    const phone = await createTestDevice(server, { user: ada, membership: member });
    const bens = await createTestDevice(server, { user: ben, membership: member });
    (await phone.api.bookmarks.add({ id: "b1", url: "https://ada.example" })).unwrap();
    (await bens.api.bookmarks.add({ id: "b2", url: "https://ben.example" })).unwrap();
    await server.settled();

    const published = await phone.api.catalogue.publish({ id: "c1", label: "one" });
    expect(published.isErr() ? published.error.message : published.value).toEqual({
      mine: 1,
      all: 2,
    });
    expect(serves(server)).not.toContain("user:server");
    // what the body wrote through `database` is everyone's: both devices come to hold it
    for (const device of [phone, bens]) {
      const read = async () => (await device.api.catalogue.list()).unwrap();
      expect(await until(async () => (await read()).data.length === 1)).toBe(true);
    }
    // and through `db`, which is the caller's, it is refused as the caller's write would be
    const smuggled = await phone.api.catalogue.smuggle({ id: "c2", label: "two" });
    expect(smuggled.isErr()).toBe(true);
    await server.$flush();
    expect(await server.$mesh.query?.('select "id" from "catalogue" order by "id"')).toEqual([
      ["c1"],
    ]);
    await phone.close();
    await bens.close();
    await server.close();
  });
});
