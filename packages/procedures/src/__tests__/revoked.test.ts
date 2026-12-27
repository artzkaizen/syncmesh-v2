import type { SqlDriver } from "@syncmesh/storage";

import { createMemoryEventStore } from "@syncmesh/engine";
import { syncedTables } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openStores } from "@syncmesh/storage";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { LogEntry } from "../index.js";

import { serverCallPath } from "../http.js";
import { createServer, sqlite } from "../index.js";
import { SECRET, SYNC, ask, enrol, prove, rooms as custody } from "./access-fixtures.js";
import { handlers, organization, procedures, schema } from "./fixtures.js";

const PHONE = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 40 + i)).unwrap();
const LAPTOP = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 41 + i)).unwrap();

const as = (who: string) => ({ authorization: `Bearer ${who}` });
const ACME = "organization:acme";

type Storage = NonNullable<Parameters<typeof createServer>[0]["storage"]>;

/** A server given `auth` over the storage a test names: `Bearer ada` and `Bearer ben` belong to acme. */
const start = async (storage: Storage, log?: (entry: LogEntry) => void) => {
  const built = {
    schema,
    procedures,
    handlers,
    storage,
    secret: SECRET,
    custody,
    auth: {
      user: (request: Request) => {
        const id = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
        return ["ada", "ben", "server"].includes(id) ? { id, name: id } : undefined;
      },
      memberships: () => [organization.membership("acme", "member")],
    },
  };
  if (log !== undefined) Object.assign(built, { log });
  return createServer(built);
};

const memory = () => sqlite({ driver: bunSqliteDriver(":memory:") });

/** The partitions a device is signed when it asks again, as whoever `who` is. */
const signed = async (
  server: Parameters<typeof enrol>[0],
  device = PHONE,
  who = "ada",
): Promise<readonly string[]> => (await enrol(server, device, as(who))).grant.partitions;

/** The answer to the phone's question, proof and all, as whoever `who` is. */
const answered = (server: Parameters<typeof prove>[0], who: string): Promise<Response> =>
  prove(server, PHONE, {}, (question) => ask(question, as(who)));

const route = (who: string) =>
  new Request("http://localhost/organizations/acme/rooms", { headers: as(who) });
const serverCall = (who: string) =>
  new Request(`http://localhost${serverCallPath("/sync", "notices.latest")}`, {
    method: "POST",
    headers: { ...as(who), "content-type": "application/json" },
  });

/** A driver whose reads or writes of what the server keeps beside its key fail while told to. */
const flaky = () => {
  const inner = bunSqliteDriver(":memory:");
  const failing = { reads: false, writes: false };
  const kept = (sql: string): boolean => sql.includes('"_device"');
  const driver: SqlDriver = {
    ...inner,
    all: (sql, params) =>
      failing.reads && kept(sql)
        ? Promise.reject(new Error("the disk did not answer"))
        : inner.all(sql, params),
    run: (sql, params) =>
      failing.writes && kept(sql) && !sql.startsWith("CREATE")
        ? Promise.reject(new Error("the disk is full"))
        : inner.run(sql, params),
  };
  return { driver, failing };
};

describe("server.access.revoke(userId): a user, on every device", () => {
  test("a device that enrols after the revocation is signed nothing", async () => {
    const server = await start(memory());
    expect(await signed(server)).toEqual([ACME]);
    expect((await server.access.revoke("ada")).isOk()).toBe(true);

    // a private window: a key the server has never seen, and her session and membership as before
    const late = await enrol(server, LAPTOP, as("ada"));
    expect(late.grant.partitions).toEqual([]);
    expect(late.body.withdrawn).toBe(true);
    // the device she had, and anybody else, as before
    expect(await signed(server)).toEqual([ACME]);
    expect((await enrol(server, PHONE, as("ada"))).body.withdrawn).toBe(true);
    const bens = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 42 + i)).unwrap();
    expect(await signed(server, bens, "ben")).toEqual([ACME]);
    await server.close();
  });

  test("a user revoked before they ever enrolled is signed nothing on their first device", async () => {
    const server = await start(memory());
    expect((await server.access.revoke("ada")).isOk()).toBe(true);
    const first = await enrol(server, PHONE, as("ada"));
    expect(first.grant.partitions).toEqual([]);
    expect(first.body.withdrawn).toBe(true);
    await server.access.refresh("ada");
    expect(await signed(server)).toEqual([]);
    await server.close();
  });

  test("neither an `.http` route, a `.server()` call nor the connection's door answers them", async () => {
    const said: LogEntry[] = [];
    const server = await start(memory(), (entry) => void said.push(entry));
    const knock = (who: string) =>
      server.custody?.gate(new Request(`${SYNC}/${ACME}`, { headers: as(who) }), ACME);
    expect((await server.handler(route("ada"))).status).toBe(200);
    expect((await server.handler(serverCall("ada"))).status).toBe(200);
    expect(await knock("ada")).toBeUndefined();

    expect((await server.access.revoke("ada")).isOk()).toBe(true);
    const routed = await server.handler(route("ada"));
    expect(routed.status).toBe(401);
    expect(await routed.json()).toMatchObject({ code: "SignedOut" });
    const called = await server.handler(serverCall("ada"));
    expect(called.status).toBe(401);
    expect((await knock("ada"))?.ok).toBe(false);
    expect(said.some((entry) => entry.message.includes("revoked the access of ada"))).toBe(true);
    // somebody else is answered as before
    expect((await server.handler(route("ben"))).status).toBe(200);
    expect(await knock("ben")).toBeUndefined();
    await server.close();
  });

  test("with a device named it stays that device's: another of the same user's enrols as before", async () => {
    const server = await start(memory());
    await signed(server);
    expect((await server.access.revoke("ada", { device: PHONE.peerId })).isOk()).toBe(true);
    expect(await signed(server, LAPTOP)).toEqual([ACME]);
    expect((await server.handler(route("ada"))).status).toBe(200);
    expect((await enrol(server, PHONE, as("ada"))).body.withdrawn).toBe(true);
    await server.close();
  });

  test("a device named that holds no access for that user is said, and nothing is ended", async () => {
    const server = await start(memory());
    await signed(server);
    // a device the server never signed, and one it signed for somebody else
    for (const [user, device] of [
      ["ada", LAPTOP.peerId],
      ["ben", PHONE.peerId],
    ] as const) {
      const none = await server.access.revoke(user, { device });
      expect(none.isErr() && none.error).toMatchObject({ _tag: "NoAccessHeld", user, device });
    }
    expect((await enrol(server, PHONE, as("ada"))).body.withdrawn).toBe(false);
    expect(await signed(server, LAPTOP)).toEqual([ACME]);
    await server.close();
  });
});

describe("where a revocation is kept", () => {
  test("beside the grants, in a server whose storage is a set of stores: a restart still refuses", async () => {
    const driver = bunSqliteDriver(":memory:");
    const stores = async () =>
      sqlite({ stores: (await openStores(driver, { tables: syncedTables(schema) })).unwrap() });
    const first = await start(await stores());
    await signed(first);
    expect(await signed(first, LAPTOP, "ben")).toEqual([ACME]);
    expect((await first.access.revoke("ada")).isOk()).toBe(true);
    expect((await first.access.revoke("ben", { device: LAPTOP.peerId })).isOk()).toBe(true);
    await first.close();

    const second = await start(await stores());
    // the user, on a device the server never saw; and the device, through a deliberate re-issue
    const fresh = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 43 + i)).unwrap();
    expect(await signed(second, fresh)).toEqual([]);
    expect((await second.handler(route("ada"))).status).toBe(401);
    await second.access.refresh("ben");
    const bens = await enrol(second, LAPTOP, as("ben"));
    expect(bens.body.withdrawn).toBe(true);
    expect(second.$mesh.grants.latest(LAPTOP.peerId)?.issuedAt.equals(bens.grant.issuedAt)).toBe(
      true,
    );
    await second.close();
  });

  test("a revocation that cannot be written fails as a value, and still ends access while the server runs", async () => {
    const { driver, failing } = flaky();
    const server = await start(sqlite({ driver }), () => undefined);
    await signed(server);
    failing.writes = true;
    const revoked = await server.access.revoke("ada");
    expect(revoked.isErr() && revoked.error).toMatchObject({ _tag: "RevocationUnkept" });
    expect(revoked.isErr() && revoked.error.message).toContain("holds only while this server runs");
    expect((await enrol(server, PHONE, as("ada"))).body.withdrawn).toBe(true);
    expect(await signed(server, LAPTOP)).toEqual([]);
    expect((await server.handler(route("ada"))).status).toBe(401);
    // asked again once the disk takes it, it is kept
    failing.writes = false;
    expect((await server.access.revoke("ada")).isOk()).toBe(true);
    await server.close();
  });

  test("a record that cannot be read admits nobody: nothing is signed, and no route answers as a user", async () => {
    const { driver, failing } = flaky();
    const server = await start(sqlite({ driver }), () => undefined);
    failing.reads = true;
    const asked = await answered(server, "ada");
    expect(asked.status).toBe(503);
    expect(await asked.json()).toMatchObject({ code: "AccessFailed" });
    expect(server.$mesh.grants.latest(PHONE.peerId)).toBeUndefined();
    expect((await server.handler(route("ada"))).status).toBe(401);
    const unread = await server.access.revoke("ada");
    expect(unread.isErr() && unread.error).toMatchObject({ _tag: "RevocationsUnread" });

    // readable again: what was revoked while it could not be read still holds, and others enrol
    failing.reads = false;
    expect(await signed(server)).toEqual([]);
    expect(await signed(server, LAPTOP, "ben")).toEqual([ACME]);
    await server.close();
  });

  test("a record that is not what the server wrote admits nobody either", async () => {
    const driver = bunSqliteDriver(":memory:");
    const first = await start(sqlite({ driver }));
    expect((await first.access.revoke("ada")).isOk()).toBe(true);
    await first.close();
    await driver.run(`UPDATE "_device" SET "value" = ? WHERE "key" = ?`, ["[", "access.revoked"]);
    const second = await start(sqlite({ driver }), () => undefined);
    expect((await answered(second, "ben")).status).toBe(503);
    expect((await second.handler(route("ben"))).status).toBe(401);
    await second.close();
  });

  test("a server with no database says a revocation holds only while it runs", async () => {
    const server = await start(sqlite({ store: createMemoryEventStore() }), () => undefined);
    await signed(server);
    const revoked = await server.access.revoke("ada");
    expect(revoked.isErr() && revoked.error).toMatchObject({ _tag: "RevocationUnkept" });
    expect(revoked.isErr() && revoked.error.message).toContain("no database");
    expect(await signed(server, LAPTOP)).toEqual([]);
    await server.close();
  });
});

describe("the id the server's own node writes under", () => {
  test("is nobody's to sign in with: enrolment refuses it in words, and no route answers it", async () => {
    const server = await start(memory(), () => undefined);
    const asked = await answered(server, "server");
    expect(asked.status).toBe(403);
    expect(await asked.json()).toMatchObject({ code: "AccessFailed" });
    expect((await server.handler(route("server"))).status).toBe(401);
    expect(server.$mesh.grants.latest(PHONE.peerId)).toBeUndefined();
    await server.close();
  });
});
