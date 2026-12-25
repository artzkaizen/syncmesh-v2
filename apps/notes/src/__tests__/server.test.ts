import { createPlaintextVault } from "@syncmesh/client";
import { httpCarrier, openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqlite } from "syncmesh/advanced";
import { z } from "zod";

import { notes } from "../db/schema.js";
import { organization, procedures, schema } from "../sync.js";
import { root, startServer, until } from "./fixtures.js";

/** The app's procedures, and one no app would write: a note in another member's name. */
const forging = {
  ...procedures,
  forge: schema.mutation.partition(organization).handler(async ({ db }) => {
    await db
      .insert(notes)
      .values({ id: "f1", body: "not mine", authorId: "someone-else", authorName: "Ada" });
  }),
};

const PORT = 4391;
const BASE = `http://localhost:${String(PORT)}`;
let server: Awaited<ReturnType<typeof startServer>>;

const idOf = z.object({ id: z.string() });
const memberOf = z.object({ id: z.string(), userId: z.string() });
const sessionOf = z.object({ user: idOf });

/** One person, as a browser would be: a cookie jar of one cookie. */
const person = async (name: string) => {
  let cookie = "";
  const call = async (method: string, path: string, body?: Readonly<Record<string, string>>) => {
    const init = { method, headers: { cookie, origin: BASE, "content-type": "application/json" } };
    if (body !== undefined) Object.assign(init, { body: JSON.stringify(body) });
    const answered = await fetch(`${BASE}${path}`, init);
    const set = answered.headers.getSetCookie().map((line) => line.split(";")[0]);
    if (set.length > 0) cookie = set.join("; ");
    const text = await answered.text();
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, parsed by whoever reads it
    const parsed: unknown = text === "" ? null : JSON.parse(text);
    return { status: answered.status, body: parsed };
  };
  const email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const signedUp = await call("POST", "/api/auth/sign-up/email", {
    name,
    email,
    password: "correct horse battery",
  });
  expect(signedUp.status).toBe(200);
  const session = sessionOf.parse((await call("GET", "/api/auth/get-session")).body);
  return { name, email, id: session.user.id, call, headers: () => ({ cookie, origin: BASE }) };
};
type Person = Awaited<ReturnType<typeof person>>;

/**
 * A device of that person: its own database and key, and nothing else handed to it. It asks the
 * server who it is, enrols, and connects by itself, as a browser does with its cookies.
 */
const device = async (who: Person) => {
  const client = openClient(
    {
      schema,
      procedures: forging,
      url: `${BASE}/sync`,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    },
    {
      vault: createPlaintextVault(),
      // a test has no cookie jar: the person's cookie rides on what a browser sends by itself
      carrier: httpCarrier(`${BASE}/sync`, { headers: who.headers, reconnectMs: 50 }),
    },
  );
  await client["~mesh"].opened;
  return client;
};

const state = (client: Awaited<ReturnType<typeof device>>) => client.status.get().state;

/** Makes an organization as `owner`, and has `member` join it by an invitation, with a role. */
const organizationWith = async (owner: Person, member?: Person, role = "member") => {
  const created = await owner.call("POST", "/api/auth/organization/create", {
    name: "Acme",
    slug: `acme-${crypto.randomUUID().slice(0, 8)}`,
  });
  expect(created.status).toBe(200);
  const organizationId = idOf.parse(created.body).id;
  if (member === undefined) return { organizationId, memberId: "" };
  const invited = await owner.call("POST", "/api/auth/organization/invite-member", {
    organizationId,
    email: member.email,
    role,
  });
  expect(invited.status).toBe(200);
  const accepted = await member.call("POST", "/api/auth/organization/accept-invitation", {
    invitationId: idOf.parse(invited.body).id,
  });
  expect(accepted.status).toBe(200);
  return {
    organizationId,
    memberId: z.object({ member: memberOf }).parse(accepted.body).member.id,
  };
};

/** Has `member` join an organization that exists, by an invitation from `owner`. */
const joins = async (owner: Person, organizationId: string, member: Person) => {
  const invited = await owner.call("POST", "/api/auth/organization/invite-member", {
    organizationId,
    email: member.email,
    role: "member",
  });
  expect(invited.status).toBe(200);
  const accepted = await member.call("POST", "/api/auth/organization/accept-invitation", {
    invitationId: idOf.parse(invited.body).id,
  });
  expect(accepted.status).toBe(200);
};

/** Whether the server lets this person's socket onto an organization's connection. */
const knocks = (who: Person, organizationId: string): Promise<"opened" | "refused"> =>
  new Promise((resolve) => {
    const socket: WebSocket = Reflect.construct(WebSocket, [
      `ws://localhost:${String(PORT)}/sync/organization:${organizationId}`,
      { headers: who.headers() },
    ]);
    socket.addEventListener("open", () => {
      socket.close();
      resolve("opened");
    });
    socket.addEventListener("error", () => resolve("refused"));
    socket.addEventListener("close", () => resolve("refused"));
  });

describe.if(root !== "")("the notes server, end to end", () => {
  beforeAll(async () => {
    server = await startServer(PORT);
  }, 60_000);
  afterAll(() => server.stop());

  test("a member's device enrols by itself and syncs into the app's Postgres; a stranger gets nothing", async () => {
    const ada = await person("Ada");
    const { organizationId } = await organizationWith(ada);

    // nothing is handed to the device but the server's address: it asks who it is and enrols
    const phone = await device(ada);
    expect(await until(() => state(phone) === "up-to-date")).toBe(true);
    expect(phone.auth.user).toMatchObject({ id: ada.id, name: "Ada", role: "owner" });
    // the organization the session made is the one it has active, and where this device starts
    expect(phone.active.get()).toEqual({ organizationId });

    // no call below names the organization
    const write = (await phone.api.notes.add({ id: "n1", body: "from the phone" })).unwrap();
    expect(write.data).toEqual({ id: "n1" });
    expect(write.partition).toEqual({ organizationId });
    // the server's own engine judges the write, stores it and signs for it: that receipt, which
    // the device learned whose to read when it enrolled, is what reads `accepted`
    expect((await write.accepted({ within: { seconds: 15 } })).isOk()).toBe(true);
    expect(write.status().server).toBe("accepted");
    expect((await phone.writes.unsent()).unwrap()).toEqual([]);

    // the server's copy is the app's own table, migrated by drizzle-kit
    const { pg } = server;
    const rows = async () =>
      pg`select id, "authorId", "authorName" from notes where "organizationId" = ${organizationId} order by id`;
    expect(await until(async () => (await rows()).length === 1)).toBe(true);
    expect((await rows())[0]).toMatchObject({ id: "n1", authorName: "Ada", authorId: ada.id });

    // a browser with no replica calls the same procedure as a route, as the signed-in member
    const routes = `/api/organizations/${organizationId}/notes`;
    expect((await ada.call("GET", routes)).body).toMatchObject([{ id: "n1" }]);
    const posted = await ada.call("POST", routes, { id: "n2", body: "from the web" });
    expect(posted).toEqual({ status: 200, body: { id: "n2" } });
    // and what it wrote on the server reaches the device
    const onPhone = async () => (await phone.api.notes.list()).unwrap().data;
    expect(await until(async () => (await onPhone()).length === 2)).toBe(true);

    // Bob signed up, and is in no organization: neither body runs for him
    const bob = await person("Bob");
    expect(await bob.call("GET", routes)).toMatchObject({
      status: 403,
      body: { code: "NotAllowed" },
    });
    const refused = await bob.call("POST", routes, { id: "b1", body: "from outside" });
    expect(refused).toMatchObject({ status: 403, body: { code: "NotAllowed" } });
    // his device is signed in and may sync nothing; the organization's connection never opens
    const laptop = await device(bob);
    expect(await until(() => state(laptop) === "up-to-date")).toBe(true);
    expect(laptop.status.get().message).toContain("nothing that syncs yet");
    expect((await laptop.api.notes.list({ organizationId })).unwrap().data).toEqual([]);
    const outside = await laptop.api.notes.add({ organizationId, id: "b2", body: "from outside" });
    expect(outside.isErr() && outside.error._tag).toBe("NotAllowed");
    expect(await knocks(bob, organizationId)).toBe("refused");
    expect(await knocks(ada, organizationId)).toBe("opened");

    // nobody writes in another member's name: the schema refuses it on the device itself
    const forged = await phone.api.forge();
    expect(forged.isErr() && forged.error).toMatchObject({ _tag: "NotAllowed" });

    // somebody with no session at all reads `signed-out`, not a dead network
    const nobody = await device({ ...bob, headers: () => ({ cookie: "", origin: BASE }) });
    expect(await until(() => state(nobody) === "signed-out")).toBe(true);
    const unsigned = await nobody.api.notes.add({ organizationId, id: "x1", body: "from nobody" });
    expect(unsigned.isErr() && unsigned.error._tag).toBe("SignedOut");

    await phone.close();
    await laptop.close();
    await nobody.close();
  }, 60_000);

  test("a member removed in better-auth loses access within seconds; a re-roled one is judged by the new role at once", async () => {
    const ada = await person("Ada");
    const ben = await person("Ben");
    const { organizationId, memberId } = await organizationWith(ada, ben, "admin");

    const owners = await device(ada);
    const bens = await device(ben);
    expect(await until(() => state(bens) === "up-to-date")).toBe(true);
    expect(bens.auth.user).toMatchObject({ name: "Ben", role: "admin" });

    (await owners.api.notes.add({ organizationId, id: "kept", body: "the owner's" })).unwrap();
    bens.active.set({ organizationId });
    const held = async () => (await bens.api.notes.list()).unwrap().data.map((note) => note.id);
    expect(await until(async () => (await held()).includes("kept"))).toBe(true);
    // an admin may delete, by the schema's own rule, and the device answers without the server
    expect((await bens.api.notes.remove.can({ id: "kept" })).isOk()).toBe(true);

    // the owner lowers Ben to member, in better-auth and nowhere else
    const lowered = await ada.call("POST", "/api/auth/organization/update-member-role", {
      organizationId,
      memberId,
      role: "member",
    });
    expect(lowered.status).toBe(200);
    const reRoled = performance.now();
    expect(await until(() => bens.auth.user?.role === "member", 5_000)).toBe(true);
    const tookRole = performance.now() - reRoled;
    // the same rule, judged on the device by the role it now holds
    expect((await bens.api.notes.remove.can({ id: "kept" })).isErr()).toBe(true);
    expect((await bens.api.notes.add({ id: "bens", body: "still a member" })).isOk()).toBe(true);
    expect(await until(async () => (await held()).length === 2)).toBe(true);

    // the owner removes Ben, in better-auth and nowhere else
    const removed = await ada.call("POST", "/api/auth/organization/remove-member", {
      organizationId,
      memberIdOrEmail: ben.email,
    });
    expect(removed.status).toBe(200);
    const removedAt = performance.now();
    // his device says so, and holds none of the organization's rows
    expect(await until(() => state(bens) === "signed-out", 5_000)).toBe(true);
    const took = performance.now() - removedAt;
    expect(bens.status.get().message).toContain("ended this device's access");
    // and it holds none of the organization's rows but the one he wrote himself, which a device
    // keeps because it may still be owed to somebody (D45); none of them reads any more
    const sqlRows = async () =>
      ((await (await bens["~mesh"].opened).query?.('select "id" from "notes"')) ?? []).flat();
    expect(await until(async () => !(await sqlRows()).includes("kept"), 5_000)).toBe(true);
    expect(await sqlRows()).toEqual(["bens"]);
    expect((await bens.api.notes.list({ organizationId })).unwrap().data).toEqual([]);
    console.log(
      JSON.stringify({
        measured: "access ended after a member was removed",
        reRoledMs: Math.round(tookRole),
        removedMs: Math.round(took),
      }),
    );
    expect(took).toBeLessThan(5_000);

    // his session goes on, and the server's routes refuse him as his device does
    const routes = `/api/organizations/${organizationId}/notes`;
    for (const asked of [
      await ben.call("GET", routes),
      await ben.call("DELETE", `${routes}/bens`),
      await ben.call("POST", routes, { id: "late", body: "after he left" }),
    ])
      expect(asked).toMatchObject({ status: 403, body: { code: "NotAllowed" } });
    const his = await server.pg`select id, body from notes where id in ('bens', 'late')`;
    expect([...his]).toMatchObject([{ id: "bens", body: "still a member" }]);

    // it is no longer served: what the owner writes next never reaches it, and its socket is shut
    (await owners.api.notes.add({ organizationId, id: "after", body: "not for Ben" })).unwrap();
    expect(await knocks(ben, organizationId)).toBe("refused");
    await Bun.sleep(500);
    expect(await sqlRows()).toEqual(["bens"]);
    expect((await bens["~mesh"].opened).transports.list()).toEqual([]);
    // the owner's device is untouched
    const owned = async () => (await owners.api.notes.list({ organizationId })).unwrap().data;
    expect((await owned()).map((note) => note.id).sort((a, b) => a.localeCompare(b))).toEqual([
      "after",
      "bens",
      "kept",
    ]);

    await owners.close();
    await bens.close();
  }, 60_000);

  test("what a member wrote before they were removed is read by a device that first connects after it", async () => {
    const ada = await person("Ada");
    const ben = await person("Ben");
    const { organizationId } = await organizationWith(ada, ben);
    const owners = await device(ada);
    const bens = await device(ben);
    expect(await until(() => state(bens) === "up-to-date")).toBe(true);
    const written = (
      await bens.api.notes.add({ organizationId, id: "left-1", body: "before he left" })
    ).unwrap();
    const answer = await written.accepted({ within: { seconds: 15 } });
    expect(answer.isErr() ? answer.error : "accepted").toBe("accepted");

    const removed = await ada.call("POST", "/api/auth/organization/remove-member", {
      organizationId,
      memberIdOrEmail: ben.email,
    });
    expect(removed.status).toBe(200);
    expect(await until(() => state(bens) === "signed-out", 5_000)).toBe(true);
    // what he writes from here is his device's alone to refuse
    const late = await bens.api.notes.add({ organizationId, id: "left-2", body: "after" });
    expect(late.isErr() && late.error._tag).toBe("NotAllowed");

    // Carol joins after that, and her device has never seen this server before
    const carol = await person("Carol");
    await joins(ada, organizationId, carol);
    const carols = await device(carol);
    carols.active.set({ organizationId });
    expect(await until(() => state(carols) === "up-to-date")).toBe(true);
    const read = async () => (await carols.api.notes.list({ organizationId })).unwrap();
    expect(await until(async () => (await read()).data.length === 1)).toBe(true);
    expect(await read()).toMatchObject({
      data: [{ id: "left-1", authorName: "Ben" }],
      answered: "settled",
    });
    expect(state(carols)).toBe("up-to-date");
    expect(carols.recovery.list()).toEqual([]);
    // and the server's own copy still has the row
    const { pg } = server;
    const kept = await pg`select id from notes where "organizationId" = ${organizationId}`;
    expect([...kept]).toMatchObject([{ id: "left-1" }]);
    await owners.close();
    await bens.close();
    await carols.close();
  }, 60_000);

  test("the server kept one copy: every event is a row of the app's own Postgres, and it wrote no file", async () => {
    const { pg } = server;
    // by room and in arrival order, each with the signature it was written or arrived under
    const logged = z
      .array(z.object({ room: z.string(), arrival: z.coerce.number(), signed: z.boolean() }))
      .parse([
        ...(await pg`select room, arrival, sig is not null as signed from syncmesh.events where local = 0 order by arrival`),
      ]);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.every((event) => event.signed)).toBe(true);
    expect(logged.some((event) => event.room.startsWith("organization:"))).toBe(true);
    const arrivals = logged.map((event) => event.arrival);
    expect(arrivals).toEqual(arrivals.toSorted((a, b) => a - b));
    // the rows it kept say which partition each is in
    const kept = z
      .array(z.object({ partition: z.string() }))
      .parse([...(await pg`select partition from syncmesh.state_rows where tbl = 'notes'`)]);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((row) => row.partition.startsWith("organization:"))).toBe(true);
    // and where it runs, there is nothing: no room file, no data directory
    expect(server.written()).toEqual([]);
  });
});
