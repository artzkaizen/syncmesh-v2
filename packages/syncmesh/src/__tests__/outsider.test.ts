import type { Membership } from "@syncmesh/schema";

import { serverApi, serverApiAs } from "@syncmesh/procedures/internal";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, personal, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

/** Whoever writes through the server into a partition they are not in is refused (D54). */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  teamId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const bookmarks = sqliteTable("bookmarks", { id: text().primaryKey(), userId: text().notNull() });
const team = partition("team", { roles: ranked("admin", "member") });
/* oxlint-disable anti-slop/no-chained-type-assertions -- one app over both, whose types differ in roles alone */
// SAFETY: the same partition declaring no roles, which nothing below asks for
const roleless = partition("team") as unknown as typeof team;
// SAFETY: a membership of the roleless team is one with no role, which its declared type asks for
const membership = (id: string, role: string | undefined) =>
  ({ partition: "team", id, role }) as unknown as Membership;
/* oxlint-enable anti-slop/no-chained-type-assertions */

const inputs = z.object({ id: z.string(), body: z.string() });

/** The app, over a partition that declares roles or one where belonging is all there is. */
const createApp = (about: typeof team) => {
  const schema = syncSchema({
    tables: {
      notes: {
        table: notes,
        partition: about,
        // no rule asks for a role: what an ex-member still passes is that a row is hers
        allow: ({ user, row, always, eq: same }) => ({
          read: always,
          write: same(row.authorId, user.id),
        }),
      },
      bookmarks: { table: bookmarks, partition: personal },
    },
  });
  const { query, mutation } = schema;
  // no body here reads `user`, which would refuse by itself
  const procedures = {
    notes: {
      list: query
        .partition(about)
        .http({ method: "GET", path: "/teams/{teamId}" })
        .handler(({ db }) => db.select().from(notes)),
      add: mutation
        .partition(about)
        .input(inputs.extend({ authorId: z.string() }))
        .http({ method: "POST", path: "/teams/{teamId}" })
        .handler(async ({ db, input: { id, body, authorId } }) => {
          await db.insert(notes).values({ id, body, authorId });
        }),
      edit: mutation
        .partition(about)
        .input(inputs)
        .http({ method: "PUT", path: "/teams/{teamId}/{id}" })
        .handler(async ({ db, input: { id, body } }) => {
          await db.update(notes).set({ body }).where(eq(notes.id, id));
        }),
      seed: mutation.partition(about).input(inputs).output(z.null()).server(),
      open: mutation.partition(about).input(inputs).output(z.null()).public().server(),
    },
    bookmarks: {
      // `userId` in an input is data: the partition written is the caller's own
      add: mutation
        .input(z.object({ id: z.string() }))
        .http({ method: "POST", path: "/bookmarks" })
        .handler(async ({ db, input: { id } }) => {
          await db.insert(bookmarks).values({ id });
        }),
    },
  };
  return { schema, procedures };
};

const start = (about: typeof team) =>
  createTestServer({
    ...createApp(about),
    log: () => undefined,
    handlers: {
      notes: {
        seed: async ({ db, user, input: { id, body } }) => {
          await db.insert(notes).values({ id, body, authorId: user.id });
          return null;
        },
        open: async ({ db, input: { id, body } }) => {
          await db.insert(notes).values({ id, body, authorId: "" });
          return null;
        },
      },
    },
  });
type Server = Awaited<ReturnType<typeof start>>;

const tokenFor = (server: Server, id: string) =>
  [...server["~testing"].members].find(([, member]) => member.user.id === id)?.[0] ?? "";

/** One request as whoever `id` names, or as nobody: its status and the tag of its refusal. */
const ask = async (
  server: Server,
  id: string | undefined,
  method: string,
  path: string,
  body?: Readonly<Record<string, string>>,
) => {
  const headers = new Headers({ "content-type": "application/json" });
  if (id !== undefined) headers.set("authorization", `Bearer ${tokenFor(server, id)}`);
  const init = { method, headers };
  if (body !== undefined) Object.assign(init, { body: JSON.stringify(body) });
  const answered = await server.handler(new Request(`http://localhost${path}`, init));
  const said = z
    .object({ code: z.string() })
    .safeParse(JSON.parse((await answered.text()) || "null"));
  return [answered.status, said.data?.code];
};

const as = (server: Server, id: string) =>
  serverApiAs(server.$mesh, createApp(team).procedures, server, { id });
const eventCount = async (server: Server) =>
  (await server.$mesh.engine.eventsSince(new Map())).unwrap().length;

const kinds = [
  { kind: "declares roles", about: team, role: "member" },
  { kind: "declares none", about: roleless, role: undefined },
] as const;
type Kind = (typeof kinds)[number];

/** A server where Ada and Bob were in `acme`, she has left since, and Mallory is in `globex` alone. */
const enter = async (kind: Kind) => {
  const server = await start(kind.about);
  const inTeam = (id: string, of: string) =>
    createTestDevice(server, { user: { id }, membership: membership(of, kind.role) });
  const his = await inTeam("bob", "acme");
  const hers = await inTeam("ada", "acme");
  await inTeam("mallory", "globex");
  const note = { id: "n1", body: "a member's", authorId: "ada" };
  expect(await ask(server, "ada", "POST", "/teams/acme", note)).toEqual([200, undefined]);
  // her session goes on after her membership
  server["~testing"].members.set(tokenFor(server, "ada"), { user: { id: "ada" } });
  await server.access.refresh("ada");
  await hers.close();
  return {
    server,
    /** What Bob's device holds of `acme`. */
    held: async () => (await his.api.notes.list({ teamId: "acme" })).unwrap().data,
    close: async () => {
      await his.close();
      await server.close();
    },
  };
};

for (const kind of kinds)
  describe(`in a partition that ${kind.kind}`, () => {
    let world: Awaited<ReturnType<typeof enter>>;
    beforeAll(async () => {
      world = await enter(kind);
    });
    afterAll(() => world.close());

    test("a request of somebody who left, of a stranger or of nobody neither writes nor reads", async () => {
      const { server } = world;
      const before = await eventCount(server);
      for (const [who, ...refused] of [
        ["ada", 403, "NotAllowed"],
        ["mallory", 403, "NotAllowed"],
        [undefined, 401, "SignedOut"],
      ] as const) {
        const note = { id: "x1", body: "from outside", authorId: who ?? "" };
        expect(await ask(server, who, "POST", "/teams/acme", note)).toEqual(refused);
        expect(await ask(server, who, "PUT", "/teams/acme/n1", { body: "after" })).toEqual(refused);
        expect(await ask(server, who, "GET", "/teams/acme")).toEqual(refused);
      }
      expect(await eventCount(server)).toBe(before);
    });

    test("`server.as` refuses them too, and takes nothing up for them", async () => {
      const { server } = world;
      const before = await eventCount(server);
      const about = { teamId: "acme" };
      for (const id of ["ada", "mallory"]) {
        const api = as(server, id).notes;
        const note = { ...about, id: "x2", body: "from outside", authorId: id };
        for (const ended of [
          await api.edit({ ...about, id: "n1", body: "after" }),
          await api.add(note),
          await api.add.can(note),
          await api.list(about),
          await api.list({ teamId: "nowhere" }),
        ])
          expect(ended.isErr() && ended.error._tag).toBe("NotAllowed");
        expect(() => api.list(about)["~mesh"].live()).toThrow("does not belong");
      }
      expect(await eventCount(server)).toBe(before);
      const held = server.$mesh.grants.latest(server.$mesh.engine.peerId)?.partitions.map(String);
      expect(held).not.toContain("team:nowhere");
    });

    test("a `.server()` body does not run for them, and a public one has no `db`", async () => {
      const { server } = world;
      const before = await eventCount(server);
      const post = { teamId: "acme", id: "s1", body: "from outside" };
      for (const name of ["notes.seed", "notes.open"]) {
        const path = `/sync/call/${name}`;
        expect(await ask(server, "mallory", "POST", path, post)).toEqual([403, "NotAllowed"]);
        expect(await ask(server, undefined, "POST", path, post)).toEqual([401, "SignedOut"]);
      }
      expect(await eventCount(server)).toBe(before);
    });

    test("the members' devices hold what members wrote, and nothing else", async () => {
      expect(await until(async () => (await world.held()).length === 1)).toBe(true);
      expect(await world.held()).toMatchObject([{ id: "n1", body: "a member's" }]);
    });
  });

test("the server's own code calls a `.server()` body about a partition it never worked in", async () => {
  const server = await start(team);
  const itself = serverApi(server.$mesh, createApp(team).procedures, server);
  const own = await itself.notes.seed({ teamId: "fresh", id: "s2", body: "x" });
  expect(own.isErr() ? own.error.message : "ran").toBe("ran");
  await server.close();
});

test("a person's own partition is written for them, and not at all for nobody", async () => {
  const server = await start(team);
  const hers = await createTestDevice(server, {
    user: { id: "mallory" },
    membership: team.membership("globex", "member"),
  });
  const mark = { id: "b1", userId: "bob" };
  expect(await ask(server, "mallory", "POST", "/bookmarks", mark)).toEqual([200, undefined]);
  expect(await server.$mesh.query?.('SELECT id, "userId" FROM bookmarks')).toEqual([
    ["b1", "mallory"],
  ]);
  const before = await eventCount(server);
  expect(await ask(server, undefined, "POST", "/bookmarks", { id: "b2" })).toEqual([
    403,
    "NotAllowed",
  ]);
  expect(await eventCount(server)).toBe(before);
  await hers.close();
  await server.close();
});
