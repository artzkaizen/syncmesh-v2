import type { LogEntry } from "@syncmesh/engine";

import { createPlaintextVault } from "@syncmesh/client";
import { createMemoryEventStore } from "@syncmesh/engine";
import { createLogger } from "@syncmesh/engine";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, createGrantRegistry, createIdentity } from "@syncmesh/wire";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";

import type { AccessQuestion } from "../access/http.js";

import { chooseAccess } from "../access/choice.js";
import { accessPath } from "../access/http.js";
import { createClient, openClient } from "../device/index.js";
import { createServer, devAuth, noteRemoteAddress, partition, ranked, sqlite } from "../index.js";
import { SECRET_VARIABLE, resolveServerKey } from "../server-key.js";
import { organization, procedures, schema } from "./fixtures.js";

const SYNC = "http://localhost/sync";
const DEVICE = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 60 + i)).unwrap();
const SECRET = bytesToHex(Uint8Array.from({ length: 32 }, (_, i) => 7 + i));

const rooms = {
  openRoomStore: () =>
    Promise.resolve({
      store: createMemoryEventStore(),
      epoch: crypto.randomUUID(),
      release: () => undefined,
    }),
};
const storage = () => sqlite({ driver: bunSqliteDriver(":memory:") });

/** One question of a device, as `POST <path>/access` carries it. */
const ask = (
  question: AccessQuestion,
  headers: Readonly<Record<string, string>> = {},
  url = SYNC,
) =>
  new Request(accessPath(url), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(question),
  });

const answerOf = z.object({
  user: z.object({ id: z.string() }).loose(),
  server: z.string(),
  active: z.record(z.string(), z.string()),
  access: z.string().optional(),
  withdrawn: z.boolean(),
});

/** The access a server answered with, as a device that believes that server reads it. */
const read = async (answered: Response) => {
  const body = answerOf.parse(await answered.json());
  const registry = createGrantRegistry({
    // SAFETY: the server's own answer names its device, which is a peer id
    issuer: body.server as typeof DEVICE.peerId,
    now: () => Temporal.Now.instant(),
  });
  const wire = Uint8Array.from(atob(body.access ?? ""), (char) => char.codePointAt(0) ?? 0);
  return { body, grant: registry.register(wire).unwrap() };
};

/** The sentence something refused with; nothing when it did not refuse. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- whatever the promise would have resolved to is not read
const refusal = (refusing: Promise<unknown>): Promise<string | undefined> =>
  refusing.then(
    () => undefined,
    (cause: Error) => cause.message,
  );

const env = process.env;
afterEach(() => {
  delete env[SECRET_VARIABLE];
  env["NODE_ENV"] = "test";
});

describe("auth, in its three forms", () => {
  test("two callbacks: who a request is from, what they belong to, and where they work", async () => {
    const sessions = new Map([
      ["ada", { id: "ada", name: "Ada", organizationId: "acme" }],
      ["bob", { id: "bob", name: "Bob", organizationId: undefined }],
    ]);
    const bearer = (request: Request) =>
      sessions.get((request.headers.get("authorization") ?? "").replace("Bearer ", ""));
    const server = await createServer({
      schema,
      procedures,
      storage: storage(),
      secret: SECRET,
      custody: rooms,
      auth: {
        user: (request) => {
          const session = bearer(request);
          return session && { id: session.id, name: session.name };
        },
        memberships: (user) =>
          user.id === "ada"
            ? [organization.membership("acme", "admin"), organization.membership("globex", "admin")]
            : [],
        active: (_user, request) => ({ organizationId: bearer(request)?.organizationId }),
      },
    });
    // nobody signed in: no access, and which device the server is, so a copy can still open
    const anonymous = await server.handler(ask({ device: DEVICE.peerId }));
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({
      code: "SignedOut",
      server: server.$mesh.engine.peerId,
    });

    // enrolment is served under the sync path, by the server itself
    expect(server["~mount"].served).toContainEqual({ method: "POST", path: "/sync/access" });
    const enrolled = await read(
      await server.handler(ask({ device: DEVICE.peerId }, { authorization: "Bearer ada" })),
    );
    expect(enrolled.body).toMatchObject({
      user: { id: "ada", name: "Ada" },
      active: { organizationId: "acme" },
      withdrawn: false,
    });
    expect(enrolled.grant).toMatchObject({
      account: "ada",
      device: DEVICE.peerId,
      role: "admin",
      claims: { name: "Ada" },
      // the partition the session works in first, then the others held under the same role
      partitions: ["organization:acme", "organization:globex"],
    });
    // seven days when the app says nothing
    expect(enrolled.grant.issuedAt.until(enrolled.grant.expiresAt).total("hours")).toBe(168);

    // the same option says who calls a route, and with which role where
    const listed = await server.handler(
      new Request("http://localhost/organizations/acme/rooms", {
        headers: { authorization: "Bearer ada" },
      }),
    );
    expect(listed.status).toBe(200);
    const outside = await server.handler(
      new Request("http://localhost/organizations/acme/rooms", {
        method: "POST",
        headers: { authorization: "Bearer bob", "content-type": "application/json" },
        body: JSON.stringify({ id: "r1", name: "Loft" }),
      }),
    );
    expect(outside.status).toBe(403);
    expect(await outside.json()).toMatchObject({ code: "NotAllowed" });
    // and who may open the connection: a member of that partition, and nobody else
    const gate = server.custody?.gate;
    const knock = (who: string, room: string) =>
      gate?.(new Request(`${SYNC}/${room}`, { headers: { authorization: `Bearer ${who}` } }), room);
    expect(await knock("ada", "organization:acme")).toBeUndefined();
    expect((await knock("bob", "organization:acme"))?.status).toBe(403);
    expect((await knock("nobody", "organization:acme"))?.status).toBe(403);
    await server.close();
  });

  test("access: { lifetime } is how long what the server signs lasts", async () => {
    const server = await createServer({
      schema,
      storage: storage(),
      secret: SECRET,
      custody: rooms,
      access: { lifetime: { hours: 4 } },
      auth: {
        user: () => ({ id: "ada", name: "Ada" }),
        memberships: () => [organization.membership("acme", "member")],
      },
    });
    const { grant } = await read(await server.handler(ask({ device: DEVICE.peerId })));
    expect(grant.issuedAt.until(grant.expiresAt).total("hours")).toBe(4);
    await server.close();
  });

  test("a sign-in that does not say what the schema says is known about a user is refused, in words", async () => {
    const entries: LogEntry[] = [];
    const server = await createServer({
      schema,
      storage: storage(),
      secret: SECRET,
      custody: rooms,
      log: (entry) => entries.push(entry),
      // `devAuth()` with no user: the schema declares `name`, and nobody has one
      auth: devAuth(),
    });
    const refused = await server.handler(ask({ device: DEVICE.peerId }));
    expect(refused.status).toBe(500);
    expect(await refused.json()).toMatchObject({ code: "AccessFailed" });
    await server.close();
  });

  test("devAuth(): one user with the top role wherever they work, from this machine only", async () => {
    const entries: LogEntry[] = [];
    const server = await createServer({
      schema,
      procedures,
      storage: storage(),
      custody: rooms,
      secret: SECRET,
      log: (entry) => entries.push(entry),
      auth: devAuth({ id: "dev", name: "Dev" }),
    });
    // it says so at every start
    expect(entries.find((entry) => entry.event === "auth.dev")).toMatchObject({ level: "warn" });
    const working = { device: DEVICE.peerId, working: { organizationId: "acme" } };
    const { grant } = await read(await server.handler(ask(working)));
    expect(grant).toMatchObject({
      account: "dev",
      // the first role the partition names
      role: "server",
      partitions: ["organization:acme"],
    });
    // a request the mount says came from another machine is nobody, whatever host it names
    const far = ask(working);
    noteRemoteAddress(far, "203.0.113.9");
    expect((await server.handler(far)).status).toBe(401);
    const near = ask(working);
    noteRemoteAddress(near, "127.0.0.1");
    expect((await server.handler(near)).status).toBe(200);
    // and with no mount to say, one sent to another host is nobody too
    expect((await server.handler(ask(working, {}, "http://notes.example/sync"))).status).toBe(401);
    await server.close();
  });

  test("devAuth() refuses to start in production", async () => {
    env["NODE_ENV"] = "production";
    const starting = createServer({
      schema,
      storage: storage(),
      custody: rooms,
      secret: SECRET,
      auth: devAuth({ id: "dev", name: "Dev" }),
    });
    expect(await refusal(starting)).toContain("cannot run in production");
  });

  test("a server built the earlier way signs nothing, and says so", async () => {
    const key = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 1 + i)).unwrap();
    const server = await createServer({ schema, storage: storage(), identity: key });
    expect(await refusal(server.access.refresh("ada"))).toContain("built without `auth`");
    expect((await server.handler(ask({}))).status).toBe(404);
    await server.close();
  });
});

describe("the server's key", () => {
  const log = createLogger(() => undefined);

  test("comes from `secret`, or from SYNCMESH_SECRET", async () => {
    const expected = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 7 + i)).unwrap();
    expect((await resolveServerKey({ secret: SECRET, log })).peerId).toBe(expected.peerId);
    env[SECRET_VARIABLE] = SECRET;
    expect((await resolveServerKey({ log })).peerId).toBe(expected.peerId);
    env[SECRET_VARIABLE] = "not a key";
    expect(await refusal(resolveServerKey({ log }))).toContain("64 hexadecimal characters");
  });

  test("in development it is made at the first start and kept in the database", async () => {
    const driver = bunSqliteDriver(":memory:");
    const entries: LogEntry[] = [];
    const first = await resolveServerKey({ driver, log: createLogger((e) => entries.push(e)) });
    const second = await resolveServerKey({ driver, log });
    expect(second.peerId).toBe(first.peerId);
    expect(entries.some((entry) => entry.event === "auth.key")).toBe(true);
    const other = await resolveServerKey({ driver: bunSqliteDriver(":memory:"), log });
    expect(other.peerId).not.toBe(first.peerId);
  });

  test("in production the server refuses to start without one from outside the database", async () => {
    env["NODE_ENV"] = "production";
    const unkeyed = resolveServerKey({ driver: bunSqliteDriver(":memory:"), log });
    expect(await refusal(unkeyed)).toContain(SECRET_VARIABLE);
    env[SECRET_VARIABLE] = SECRET;
    expect((await resolveServerKey({ log })).peerId).toBeString();
  });
});

describe("one role per access", () => {
  const admin = (id: string) => organization.membership(id, "admin");
  const member = (id: string) => organization.membership(id, "member");

  test("every partition held under the role of the one somebody works in", () => {
    const held = [member("a"), admin("b"), member("c")];
    expect(chooseAccess(held, [])).toMatchObject({
      role: "member",
      partitions: ["organization:a", "organization:c"],
      left: [admin("b")],
    });
    // working where the role is another one moves the access there
    expect(chooseAccess(held, ["organization:b"])).toMatchObject({
      role: "admin",
      partitions: ["organization:b"],
    });
    // a preference for somewhere they do not belong is passed over
    expect(chooseAccess(held, ["organization:x", "organization:c"]).partitions).toEqual([
      "organization:c",
      "organization:a",
    ]);
    expect(chooseAccess([], ["organization:a"])).toEqual({
      role: undefined,
      partitions: [],
      left: [],
    });
  });
});

/* The compile-time half: what each of these lines is typed as is the test. */
describe("as types", () => {
  test("a membership names only a role its partition declared", () => {
    expect(organization.membership("acme", "member")).toEqual({
      partition: "organization",
      id: "acme",
      role: "member",
    });
    // @ts-expect-error -- "janitor" is not a role of `organization`
    organization.membership("acme", "janitor");
    // @ts-expect-error -- a partition with roles asks for one
    organization.membership("acme");
    const open = partition("board");
    expect(open.membership("b1")).toEqual({ partition: "board", id: "b1", role: undefined });
    // @ts-expect-error -- a partition with no roles takes none
    open.membership("b1", "member");
    const flat = partition("ward", { roles: ranked("nurse") });
    // @ts-expect-error -- another partition's role
    flat.membership("w1", "admin");
  });

  test("`auth.user` answers with what the schema says is known about a user", () => {
    const options = { schema, storage: storage(), secret: SECRET, custody: rooms };
    const typed = () => [
      createServer({
        ...options,
        auth: {
          user: () => ({ id: "ada", name: "Ada" }),
          // `user` is typed from the schema here, with nothing annotated
          memberships: (user) => [organization.membership(user.name, "member")],
        },
      }),
      createServer({
        ...options,
        auth: {
          // @ts-expect-error -- the schema says a user has a name
          user: () => ({ id: "ada" }),
          memberships: () => [],
        },
      }),
      createServer({ ...options, auth: devAuth() }),
      createServer({ ...options, auth: devAuth({ id: "dev", name: "Dev" }) }),
      // @ts-expect-error -- memberships is not optional
      createServer({ ...options, auth: { user: () => ({ id: "ada", name: "Ada" }) } }),
      // @ts-expect-error -- a lifetime is a duration, never a bare number
      createServer({ ...options, auth: devAuth(), access: { lifetime: 7 } }),
    ];
    expect(typed).toBeFunction();
  });

  test('`active: "explicit"` makes the partition\'s id required in every call', async () => {
    const wiring = { vault: createPlaintextVault() };
    const ambient = createClient({ schema, procedures });
    const explicit = openClient(
      { schema, procedures, active: "explicit", storage: storage() },
      wiring,
    );
    const calls = () => [
      // the default: the id only to reach a partition that is not the active one
      ambient.api.rooms.list(),
      ambient.api.rooms.list({ organizationId: "acme" }),
      ambient.api.rooms.add({ id: "r", name: "R" }),
      explicit.api.rooms.list({ organizationId: "acme" }),
      explicit.api.rooms.add({ organizationId: "acme", id: "r", name: "R" }),
      explicit.api.rooms.remove.can({ organizationId: "acme", id: "r" }),
      // @ts-expect-error -- explicit: a read names its organization
      explicit.api.rooms.list(),
      // @ts-expect-error -- explicit: a write names its organization
      explicit.api.rooms.add({ id: "r", name: "R" }),
      // @ts-expect-error -- explicit: so does asking whether it would be allowed
      explicit.api.rooms.remove.can({ id: "r" }),
    ];
    expect(calls).toBeFunction();
    // and nothing fills it in at run time either: the active partition is not read
    explicit.active.set({ organizationId: "acme" });
    // @ts-expect-error -- the same call, made to see what it answers
    const unnamed = await explicit.api.rooms.add({ id: "r", name: "R" });
    expect(unnamed.isErr() && unnamed.error._tag).toBe("NoActivePartition");
    await ambient.close();
    await explicit.close();
  });
});
