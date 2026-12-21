import { createPlaintextVault } from "@syncmesh/client";
import { NeedsAuth } from "@syncmesh/procedures";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqlite } from "syncmesh/advanced";
import {
  enrolDevice,
  fetchSyncConfig,
  openClient,
  relayTransport,
  webSocketDial,
} from "syncmesh/internal";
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
  const signedUp = await call("POST", "/api/auth/sign-up/email", {
    name,
    email: `${name.toLowerCase()}@example.com`,
    password: "correct horse battery",
  });
  expect(signedUp.status).toBe(200);
  return { name, call, headers: () => ({ cookie, origin: BASE }) };
};

/** A device of that person: its own database and key, built with what the server says to trust. */
const device = async (who: Awaited<ReturnType<typeof person>>, organizationId: string) => {
  const config = (await fetchSyncConfig({ basePath: `${BASE}/api/auth` })).unwrap();
  const client = openClient(
    {
      schema,
      procedures: forging,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      log: () => undefined,
    },
    {
      vault: createPlaintextVault(),
      trust: { issuer: config.issuer },
      // the server's own device: what a write's `accepted` is read from
      server: config.issuer,
      transports: [
        relayTransport({
          dial: webSocketDial(`ws://localhost:${String(PORT)}/sync/${organizationId}`, {
            headers: who.headers,
          }),
          reconnectMs: 50,
        }),
      ],
    },
  );
  const mesh = await client["~mesh"].opened;
  // what enrolment registers the access with, until the client enrols by itself
  return {
    client,
    api: client.api,
    mesh,
    enrolling: { $mesh: mesh, $grants: mesh.grants, $auth: mesh.auth },
  };
};

describe.if(root !== "")("the notes server, end to end", () => {
  beforeAll(async () => {
    server = await startServer(PORT);
  }, 60_000);
  afterAll(() => server.stop());

  test("a member's device syncs into the app's Postgres; a stranger gets nothing", async () => {
    const ada = await person("Ada");
    const created = await ada.call("POST", "/api/auth/organization/create", {
      name: "Acme",
      slug: `acme-${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(created.status).toBe(200);
    const organizationId = idOf.parse(created.body).id;

    // the device is enrolled from Ada's membership: no invite, and the role is the member's own
    const phone = await device(ada, organizationId);
    const enrolled = (
      await enrolDevice(phone.enrolling, { basePath: `${BASE}/api/auth`, headers: ada.headers })
    ).unwrap();
    expect(enrolled).toMatchObject({
      organizationId,
      role: "owner",
      partition: `organization:${organizationId}`,
    });

    // the organization the person is working in: no call below names it
    phone.client.active.set({ organizationId });
    const write = (await phone.api.notes.add({ id: "n1", body: "from the phone" })).unwrap();
    expect(write.data).toEqual({ id: "n1" });
    expect(write.partition).toEqual({ organizationId });
    expect(write.changes).toMatchObject([
      {
        table: "notes",
        kind: "insert",
        key: "n1",
        row: { body: "from the phone", authorName: "Ada" },
      },
    ]);
    // through an organization's room, the server's own engine judges the write, stores it and
    // signs for it: that receipt, and nothing a room says, is what reads `accepted`
    const answer = await write.accepted({ within: { seconds: 15 } });
    expect(answer.isOk()).toBe(true);
    expect(write.status().server).toBe("accepted");
    expect((await phone.client.writes.unsent()).unwrap()).toEqual([]);

    // the server's copy is the app's own table, migrated by drizzle-kit
    const { pg } = server;
    const rows = async () =>
      pg`select id, "authorId", "authorName", "organizationId" from notes order by id`;
    expect(await until(async () => (await rows()).length === 1)).toBe(true);
    // written under the member the device was enrolled as, in the organization the call was about:
    // the call named neither, and the column is the app's own, a foreign key to better-auth's row
    expect((await rows())[0]).toMatchObject({ id: "n1", authorName: "Ada", organizationId });

    // a browser with no replica calls the same procedure as a route, as the signed-in member
    const routes = `/api/organizations/${organizationId}/notes`;
    const listed = await ada.call("GET", routes);
    expect(listed.body).toMatchObject([{ id: "n1", body: "from the phone" }]);
    const posted = await ada.call("POST", routes, { id: "n2", body: "from the web" });
    // a caller without the client is answered what the procedure's output declares
    expect(posted).toEqual({ status: 200, body: { id: "n2" } });
    // the same member, by the session this time
    expect(await until(async () => (await rows()).length === 2)).toBe(true);
    const [fromPhone, fromWeb] = await rows();
    expect(fromWeb).toMatchObject({ id: "n2", authorName: "Ada", authorId: fromPhone?.authorId });
    // and what it wrote on the server reaches the device
    const onPhone = async () => (await phone.api.notes.list()).unwrap().data;
    expect(await until(async () => (await onPhone()).length === 2)).toBe(true);

    // Bob signed up, and is in no organization
    const bob = await person("Bob");
    expect((await bob.call("GET", routes)).body).toEqual([]);
    // a session with no active organization is nobody to `syncmeshAuth`, so the refusal reads
    // `SignedOut`; it is `NotAllowed` once sign-in says who is calling apart from where
    const refused = await bob.call("POST", routes, { id: "b1", body: "from outside" });
    expect(refused).toMatchObject({ status: 401, body: { code: "SignedOut" } });
    // the routes are described where the server's base says, from the procedures themselves
    const described = await ada.call("GET", "/api/openapi.json");
    expect(described.body).toMatchObject({
      info: { title: "Notes" },
      paths: {
        "/api/organizations/{organizationId}/notes": { get: {}, post: {} },
        "/api/organizations/{organizationId}/notes/{id}": { delete: {} },
      },
    });
    const laptop = await device(bob, organizationId);
    const notEnrolled = await enrolDevice(laptop.enrolling, {
      basePath: `${BASE}/api/auth`,
      headers: bob.headers,
      organizationId,
    });
    expect(notEnrolled.isErr() && notEnrolled.error instanceof NeedsAuth).toBe(true);
    // his device was never let onto the room either: it holds nothing
    await Bun.sleep(300);
    expect((await laptop.api.notes.list({ organizationId })).unwrap().data).toEqual([]);

    // nobody writes in another member's name: the schema refuses it on the device itself
    const forged = await phone.api.forge();
    expect(forged.isErr() && forged.error).toMatchObject({ _tag: "NotAllowed" });

    // the same refusal through the app's own procedure is a value, with a sentence
    const removed = await phone.api.notes.remove({ id: "never-there" });
    expect(removed.isErr() && removed.error._tag).toBe("NothingWritten");

    await phone.client.close();
    await laptop.client.close();
  }, 60_000);
});
