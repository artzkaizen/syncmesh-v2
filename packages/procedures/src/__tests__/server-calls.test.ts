import { createPlaintextVault } from "@syncmesh/client";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { describe, expect, test } from "bun:test";

import type { Caller } from "../index.js";

import { openMesh } from "../client.js";
import { httpAnswer, serverLink, sqlite } from "../index.js";
import {
  ACME,
  GLOBEX,
  byHeader,
  issuer,
  member,
  notices,
  procedures,
  request,
  rooms,
  schema,
  startServer,
} from "./fixtures.js";

type Server = Awaited<ReturnType<typeof startServer>>;

/** A response's JSON, as whatever the server sent. */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, read by the assertion that follows
const json = async (response: Response): Promise<unknown> => response.json();

/** A device with no local write to make: it only calls the server, as whoever `as` names. */
const device = (server: Server | undefined, as?: string) => {
  const headers = as === undefined ? undefined : { "x-user": as };
  const reach = server ?? { handler: () => Promise.reject(new TypeError("fetch failed")) };
  const link = serverLink("http://server.test/sync", {
    ...(headers !== undefined && { headers }),
    // the server in this process, reached as a network would reach it
    fetch: (url, init) => reach.handler(new Request(url, init)),
  });
  return openMesh({
    schema,
    procedures,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    vault: createPlaintextVault(),
    trust: { issuer: issuer.peerId },
    link,
    log: () => undefined,
  });
};

const seed = async (server: Server) => {
  const acme = server.mesh.on(`organization:${ACME}`).unwrap();
  await acme.db.insert(rooms).values({
    id: "a1",
    organizationId: ACME,
    name: "Atrium",
    bookedBy: "ada",
    bookedByName: "Ada",
  });
  const globex = server.mesh.on(`organization:${GLOBEX}`).unwrap();
  await globex.db.insert(rooms).values({
    id: "g1",
    organizationId: GLOBEX,
    name: "Roof",
    bookedBy: "bo",
    bookedByName: "Bo",
  });
};

describe("a `.server()` call reaches the server with no route declared", () => {
  test("the body runs on the server: `db` limited as the caller's, `database` whole", async () => {
    const server = await startServer({ http: { base: "/api" } });
    await seed(server);
    // no route was declared for it, and none is served
    expect(server.routes.some((route) => route.name === "rooms.reserve")).toBe(false);

    const phone = device(server, "Ada");
    const reserved = await phone.rooms.reserve({ organizationId: ACME, id: "a2", name: "Annex" });
    // Ada may read acme's one room; the server sees globex's too
    expect(reserved.unwrap()).toEqual({ id: "a2", visible: 1, all: 2 });
    // the body was handed Ada as `user`, from the session and not from the input
    const written = server.mesh.on(`organization:${ACME}`).unwrap();
    const held = await written.db.select().from(written.read(rooms));
    expect(held.find((room) => room.id === "a2")).toMatchObject({
      bookedBy: "ada",
      bookedByName: "Ada",
    });
    await phone.$close();
    await server.close();
  });

  test("the endpoint is under the sync path, and answers only bodies that live on the server", async () => {
    const server = await startServer();
    expect(server.path).toBe("/sync");
    const body = { organizationId: ACME, id: "a2", name: "Annex" };
    const called = await server.handler(
      request("POST", "/sync/call/rooms.reserve", { as: "Ada", body }),
    );
    expect([called.status, await json(called)]).toEqual([200, { id: "a2", visible: 0, all: 0 }]);
    // a device runs every other procedure itself: none of them is reachable here
    const local = await server.handler(
      request("POST", "/sync/call/rooms.add", { as: "Ada", body }),
    );
    expect([local.status, await json(local)]).toMatchObject([404, { code: "NoSuchProcedure" }]);
    expect(
      (await server.handler(request("GET", "/sync/call/rooms.reserve", { as: "Ada" }))).status,
    ).toBe(404);
    await server.close();
  });

  test("a declared error crosses under its own tag, and an input the schema refuses is InputInvalid", async () => {
    const server = await startServer();
    await seed(server);
    const phone = device(server, "Ada");
    const taken = await phone.rooms.reserve({ organizationId: ACME, id: "a3", name: "Atrium" });
    expect(taken.isErr() && taken.error).toMatchObject({
      _tag: "NameTaken",
      message: "That name is already reserved",
    });
    const invalid = await phone.rooms.reserve({ organizationId: ACME, id: "a3", name: " " });
    expect(invalid.isErr() && invalid.error).toMatchObject({ _tag: "InputInvalid" });
    // with no id and nothing active the call never leaves the device
    const nowhere = await phone.rooms.reserve({ id: "a3", name: "Lobby" });
    expect(nowhere.isErr() && nowhere.error).toMatchObject({ _tag: "NoActivePartition" });
    await phone.$close();
    await server.close();
  });

  test("offline, the call fails at once with ServerUnreachable; nothing is queued", async () => {
    const offline = device(undefined, "Ada");
    const unreached = await offline.rooms.reserve({
      organizationId: ACME,
      id: "a2",
      name: "Annex",
    });
    expect(unreached.isErr() && unreached.error).toMatchObject({
      _tag: "ServerUnreachable",
      path: "rooms.reserve",
      message: "rooms.reserve runs on the server, which could not be reached: fetch failed",
    });
    await offline.$close();
    // a device that was given no way to the server says the same
    const alone = openMesh({
      schema,
      procedures,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      vault: createPlaintextVault(),
      trust: { issuer: issuer.peerId },
      log: () => undefined,
    });
    const unlinked = await alone.notices.count();
    expect(unlinked.isErr() && unlinked.error).toMatchObject({
      _tag: "ServerUnreachable",
      message: "notices.count runs on the server, and this device has no connection to it",
    });
    await alone.$close();
  });
});

describe("who a `.server()` body answers", () => {
  test("in no partition, a caller with no user is refused unless the procedure says .public()", async () => {
    const server = await startServer();
    await server.mesh.on().unwrap().db.insert(notices).values({ id: "n1", line: "closed Friday" });
    const stranger = device(server);
    const refused = await stranger.notices.latest();
    expect(refused.isErr() && refused.error).toMatchObject({
      _tag: "SignedOut",
      message: "notices.latest answers a signed-in user, and nobody is signed in",
    });
    // `.public()`: the body runs, and is handed no user
    expect((await stranger.notices.count()).unwrap()).toEqual({ notices: 0 });
    const ada = device(server, "Ada");
    expect((await ada.notices.count()).unwrap()).toEqual({ notices: 1 });
    expect((await ada.notices.latest()).unwrap()).toEqual([{ id: "n1", line: "closed Friday" }]);
    await stranger.$close();
    await ada.$close();
    await server.close();
  });

  test("a host that turns the request away before syncmesh runs is SignedOut on the device", async () => {
    const server = await startServer({
      authenticate: (incoming) => byHeader(incoming) ?? undefined,
    });
    const gate = {
      handler: async (incoming: Request) =>
        incoming.headers.has("x-user")
          ? server.handler(incoming)
          : new Response(null, { status: 401 }),
    };
    const link = serverLink("http://server.test/sync", {
      fetch: (url, init) => gate.handler(new Request(url, init)),
    });
    const answered = await link("notices.count", undefined);
    expect(answered.isErr() && answered.error).toMatchObject({ _tag: "SignedOut" });
    await server.close();
  });
});

describe("a refusal is a tag and a sentence", () => {
  const as = (caller: Caller) => ({ caller });

  test("each tag of the error table, with the status a caller without the client is sent", async () => {
    const server = await startServer();
    await seed(server);
    const ada = member("Ada");
    const about = { organizationId: ACME };
    const tagged = async (
      name: string,
      input: Readonly<Record<string, string>>,
      caller?: Caller,
    ) => {
      const ended = await server.call(name, input, caller === undefined ? {} : as(caller));
      const answer = httpAnswer(ended);
      return [ended.outcome, answer.status, answer.body];
    };

    expect(await tagged("rooms.add", { ...about, id: "x", name: "" }, ada)).toMatchObject([
      "refused",
      400,
      { code: "InputInvalid" },
    ]);
    expect(await tagged("rooms.add", { id: "x", name: "Hall" }, ada)).toMatchObject([
      "refused",
      400,
      { code: "NoActivePartition", partition: "organization" },
    ]);
    // nobody is acting, and the body takes `user`
    expect(await tagged("rooms.add", { ...about, id: "x", name: "Hall" })).toMatchObject([
      "refused",
      401,
      { code: "SignedOut" },
    ]);
    // somebody who does not belong to that organization
    expect(
      await tagged("rooms.add", { organizationId: GLOBEX, id: "x", name: "Hall" }, ada),
    ).toMatchObject([
      "refused",
      403,
      {
        code: "NotAllowed",
        rule: "belongs to this partition",
        message: `ada does not belong to organization:${GLOBEX}, which this call is about`,
      },
    ]);
    // a rule refused: only an admin deletes, and the sentence says which part failed
    expect(await tagged("rooms.remove", { ...about, id: "a1" }, ada)).toEqual([
      "refused",
      403,
      {
        code: "NotAllowed",
        rule: 'user.role("admin")',
        message: 'delete on rooms is not allowed: its delete rule asks for user.role("admin")',
      },
    ]);
    expect(
      await tagged("rooms.remove", { ...about, id: "nothing-there" }, member("Grace", "admin")),
    ).toMatchObject(["refused", 422, { code: "NothingWritten" }]);
    expect(await tagged("rooms.reserve", { ...about, id: "a9", name: "Atrium" }, ada)).toEqual([
      "refused",
      422,
      { code: "NameTaken", message: "That name is already reserved" },
    ]);
    await server.close();
  });

  test("nobody calling, where somebody must be, is SignedOut before the body runs, and somebody who does not belong is NotAllowed", async () => {
    const server = await startServer();
    await seed(server);
    const about = { organizationId: ACME };
    // the body reads no `user`, and still does not run for nobody: the partition has roles
    expect(await server.call("rooms.list", about)).toMatchObject({
      outcome: "refused",
      error: { _tag: "SignedOut" },
    });
    // this body reads no `user` either, and does not run for somebody of another organization
    const outsider = { account: "eve", claims: { name: "Eve" } };
    expect(await server.call("rooms.list", about, as(outsider))).toMatchObject({
      outcome: "refused",
      error: { _tag: "NotAllowed" },
    });
    expect(await server.call("rooms.list", about, as(member("Ada")))).toMatchObject({
      outcome: "answered",
      data: [{ id: "a1" }],
    });
    await server.close();
  });

  test("access that does not say what the schema knows about a user is SignedOut", async () => {
    const server = await startServer();
    const nameless = { account: "ada", role: "member", partitions: [`organization:${ACME}`] };
    const ended = await server.call(
      "rooms.add",
      { organizationId: ACME, id: "x", name: "Hall" },
      as(nameless),
    );
    expect(ended).toMatchObject({ outcome: "refused", error: { _tag: "SignedOut" } });
    await server.close();
  });
});
