import { createMemoryEventStore } from "@syncmesh/engine";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { sqlite } from "syncmesh/advanced";
import { createServer } from "syncmesh/server";
import { z } from "zod";

import { T0, procedures as userful, schema as usersSchema } from "./fixtures.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const organization = partition("organization", { roles: ranked("server", "admin", "member") });
/** Nothing is said to be known about a user beside an id and a role, so the server itself is one. */
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const procedures = {
  notes: {
    list: schema.query.partition(organization).handler(({ db }) => db.select().from(notes)),
    add: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string().min(1) }))
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({ id: input.id, body: input.body, authorId: user.id });
      }),
    remove: schema.mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
  },
};

const SECRET = "07".repeat(32);
const rooms = {
  openRoomStore: () =>
    Promise.resolve({
      store: createMemoryEventStore(),
      epoch: crypto.randomUUID(),
      release: () => undefined,
    }),
};
const auth = {
  user: () => ({ id: "ada" }),
  memberships: () => [organization.membership("acme", "member")],
};
const built = () => ({
  schema,
  procedures,
  storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
  custody: rooms,
  secret: SECRET,
  log: () => undefined,
});

describe("what createServer returns (plan/api-redesign.md, 5.4)", () => {
  test("server.api is the procedures run as the server itself, with a client's call results", async () => {
    const server = await createServer({ ...built(), auth, clock: { now: () => T0 } });
    const about = { organizationId: "acme" };
    const written = await server.api.notes.add({ ...about, id: "n1", body: "from the server" });
    expect(written.isErr() ? written.error : "written").toBe("written");
    const write = written.unwrap();
    expect(write.partition).toEqual(about);
    expect(write.changes).toMatchObject([{ table: "notes", kind: "insert", key: "n1" }]);
    expect(write.at.equals(T0)).toBe(true);
    // the server has stored what it wrote itself
    expect((await write.accepted({ within: { seconds: 1 } })).isOk()).toBe(true);
    expect(write.status().server).toBe("accepted");

    const read = (await server.api.notes.list(about)).unwrap();
    expect(read).toMatchObject({
      data: [{ id: "n1", body: "from the server", authorId: "server" }],
      answered: "settled",
    });
    expect((await server.api.notes.remove.can({ ...about, id: "n1" })).isOk()).toBe(true);
    const refused = await server.api.notes.add({ ...about, id: "n2", body: "" });
    expect(refused.isErr() && refused.error._tag).toBe("InputInvalid");
    /** Never run: the server works in no one organization, so a call names its own. */
    const refusedByTheCompiler = () => [
      // @ts-expect-error the organization's id is required
      server.api.notes.list(),
      // @ts-expect-error a write is awaited for the write: it hands back no handle
      server.api.notes.add({ ...about, id: "n3", body: "x" }).status,
    ];
    expect(refusedByTheCompiler).toBeFunction();
    await server.close();
  });

  test("a body that reads what the schema says is known about a user is not run as the server, and says so", async () => {
    const named = {
      user: () => ({ id: "ada", name: "Ada" }),
      memberships: () => [organization.membership("acme", "member")],
    };
    const server = await createServer({
      ...built(),
      schema: usersSchema,
      procedures: userful,
      auth: named,
    });
    const about = { organizationId: "acme" };
    // the server is no user with a name: a body that reads none still runs as the server itself
    expect((await server.api.notes.list(about)).unwrap()).toEqual({
      data: [],
      answered: "settled",
    });
    const written = await server.api.notes.add({ ...about, id: "n1", body: "x" });
    expect(written.isErr() && written.error._tag).toBe("SignedOut");
    await server.close();
  });

  test("server.status says what the server is doing, and what is stuck", async () => {
    const server = await createServer({ ...built(), auth });
    const said: string[] = [];
    const off = server.status.subscribe(() => said.push(server.status.get().state));
    expect(server.status.get()).toEqual({
      state: "running",
      message: "The server is running, and nothing it holds is stuck.",
      stuck: [],
    });
    off();
    await server.close();
  });

  test("the options are the document's: `auth` is required, and the engine's are grouped", () => {
    const seven = Temporal.Duration.from({ days: 7 });
    /** Never run: what the compiler must take, and refuse. */
    const typed = () => [
      createServer({ ...built(), auth, clock: { now: () => T0, drift: seven } }),
      createServer({ ...built(), auth, limits: { maxConnections: 10 }, retention: {} }),
      // @ts-expect-error `auth` is required: a server says who a request is from
      createServer({ ...built() }),
      // @ts-expect-error the clock is said under `clock`, and `now` is not an option
      createServer({ ...built(), auth, now: () => T0 }),
      // @ts-expect-error a clock's drift is a duration, never a bare number
      createServer({ ...built(), auth, clock: { drift: 300 } }),
    ];
    expect(typed).toBeFunction();
  });
});
