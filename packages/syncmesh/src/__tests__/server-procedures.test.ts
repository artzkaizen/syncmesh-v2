import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { openTestDevice } from "../test-device.js";

const rooms = sqliteTable("rooms", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  name: text().notNull(),
});
const organization = partition("organization", { roles: ranked("server", "member") });
const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    rooms: {
      table: rooms,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  rooms: {
    list: query.partition(organization).handler(({ db }) => db.select().from(rooms)),
    reserve: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), name: z.string() }))
      .output(z.object({ id: z.string(), by: z.string() }))
      .errors({ NameTaken: { message: "That name is already reserved" } })
      .server(),
    count: query
      .partition(organization)
      .output(z.object({ rooms: z.number() }))
      .server(),
  },
};

const ada = { id: "ada", name: "Ada" };
const member = organization.membership("acme", "member");

describe("a test device and the bodies its server was given", () => {
  test("a `.server()` call from a test device runs the body in process, as the device's user", async () => {
    const server = await createTestServer({
      schema,
      procedures,
      handlers: {
        rooms: {
          reserve: async ({ input, user, db, errors }) => {
            if (input.name === "Atrium") throw errors.NameTaken();
            if (input.name === "Broken") throw new Error("a bug in the server's body");
            await db.insert(rooms).values({ id: input.id, name: input.name });
            return { id: input.id, by: user.name };
          },
          count: async ({ db }) => ({ rooms: (await db.select().from(rooms)).length }),
        },
      },
    });
    const phone = await createTestDevice(server, { user: ada, membership: member });
    const about = { organizationId: "acme" };

    const reserved = await phone.api.rooms.reserve({ ...about, id: "r1", name: "Roof" });
    expect(reserved.isErr() ? reserved.error : reserved.value).toEqual({ id: "r1", by: "Ada" });
    expect((await phone.api.rooms.count(about)).unwrap()).toEqual({ rooms: 1 });
    // what the server wrote for her reaches her device like any other write
    await server.settled();
    expect((await phone.api.rooms.list(about)).unwrap().data).toMatchObject([{ id: "r1" }]);

    // a failure the procedure declared is a value under its own tag
    const taken = await phone.api.rooms.reserve({ ...about, id: "r2", name: "Atrium" });
    expect(taken.isErr() && taken.error).toMatchObject({
      _tag: "NameTaken",
      message: "That name is already reserved",
    });
    // and a body that throws what it never declared is a value too: the call settles
    const broken = await phone.api.rooms.reserve({ ...about, id: "r3", name: "Broken" });
    expect(broken.isErr() && broken.error).toMatchObject({
      _tag: "ServerUnreachable",
      path: "rooms.reserve",
    });
    // told as the body's fault it is, so nobody goes looking for a lost connection
    expect(broken.isErr() && broken.error.message).toContain(
      "its body there threw something the procedure never declared",
    );
    await phone.close();
    await server.close();
  });

  test("a test device the test took offline says ServerUnreachable, at once", async () => {
    const server = await createTestServer({
      schema,
      procedures,
      handlers: { rooms: { reserve: () => ({ id: "x", by: "x" }), count: () => ({ rooms: 0 }) } },
    });
    let online = true;
    const phone = openTestDevice(
      server,
      { user: ada, membership: member },
      { reachable: () => online },
    );
    await phone["~mesh"].opened;
    await phone.auth.refresh();
    online = false;
    const counted = await phone.api.rooms.count({ organizationId: "acme" });
    expect(counted.isErr() && counted.error._tag).toBe("ServerUnreachable");
    await phone.close();
    await server.close();
  });
});
