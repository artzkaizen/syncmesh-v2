import { PGlite } from "@electric-sql/pglite";
import { pgliteDriver } from "@syncmesh/postgres";
import { createServer, postgres } from "@syncmesh/procedures";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createGrantRegistry, createIdentity } from "@syncmesh/wire";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization } from "better-auth/plugins";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { syncmeshAuth } from "../index.js";

const BASE = "http://localhost:3000";
const org = partition("org", { roles: ranked("owner", "admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member") }),
    },
  },
});
const serverKey = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 20 + i)).unwrap();
const deviceKey = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();

/** A better-auth instance with organizations, over its in-memory database, and the integration. */
const start = () => {
  const sync = syncmeshAuth({ kind: "org", claims: (member) => ({ name: member.name }) });
  const auth = betterAuth({
    baseURL: BASE,
    secret: "s".repeat(32),
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
      organization: [],
      member: [],
      invitation: [],
    }),
    emailAndPassword: { enabled: true },
    plugins: [organization(), sync.plugin],
  });
  return { sync, auth };
};

const node = () =>
  createServer({
    schema,
    identity: serverKey,
    trust: { issuer: serverKey.peerId, issuerKey: serverKey },
    storage: postgres({ driver: pgliteDriver(new PGlite()) }),
  });

const enrolled = z.object({
  grant: z.string(),
  organizationId: z.string(),
  partition: z.string(),
  room: z.string(),
  role: z.string(),
});
const idOf = z.object({ id: z.string() });

/** One signed-up person, talking to the auth handler as a browser would: one cookie. */
const person = async (auth: ReturnType<typeof start>["auth"], name: string) => {
  let cookie = "";
  const call = async (method: string, path: string, body?: Readonly<Record<string, string>>) => {
    const init = { method, headers: { cookie, origin: BASE, "content-type": "application/json" } };
    if (body !== undefined) Object.assign(init, { body: JSON.stringify(body) });
    const answered = await auth.handler(new Request(`${BASE}/api/auth${path}`, init));
    const set = answered.headers.getSetCookie().map((line) => line.split(";")[0]);
    if (set.length > 0) cookie = set.join("; ");
    const text = await answered.text();
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, parsed by whoever reads it
    const parsed: unknown = text === "" ? null : JSON.parse(text);
    return { status: answered.status, body: parsed };
  };
  await call("POST", "/sign-up/email", {
    name,
    email: `${name.toLowerCase()}@example.com`,
    password: "correct horse battery",
  });
  return {
    call,
    request: (path: string) => new Request(`${BASE}${path}`, { headers: { cookie } }),
  };
};

describe("syncmeshAuth: a better-auth session is who syncmesh sees", () => {
  test("a member's device is enrolled by the membership, and the session is the caller", async () => {
    const { sync, auth } = start();
    const ada = await person(auth, "Ada");
    const created = await ada.call("POST", "/organization/create", { name: "Acme", slug: "acme" });
    const organizationId = idOf.parse(created.body).id;

    // before the syncmesh server is bound, enrolment says so and nothing is issued
    const early = await ada.call("POST", "/syncmesh/enroll", { device: deviceKey.peerId });
    expect(early.status).toBe(503);

    const server = await node();
    await sync.attach(server, auth);
    try {
      const config = await ada.call("GET", "/syncmesh/config");
      expect(config.body).toMatchObject({ issuer: serverKey.peerId });

      const answered = await ada.call("POST", "/syncmesh/enroll", { device: deviceKey.peerId });
      expect(answered.status).toBe(200);
      const enrolment = enrolled.parse(answered.body);
      expect(enrolment).toMatchObject({
        organizationId,
        partition: `org:${organizationId}`,
        room: organizationId,
        // the organization's creator is its owner in better-auth, and so in the schema's rules
        role: "owner",
      });
      // the grant is the issuer's own: a device that believes this server registers it
      const registry = createGrantRegistry({
        issuer: serverKey.peerId,
        now: () => Temporal.Now.instant(),
      });
      const wire = Uint8Array.from(atob(enrolment.grant), (char) => char.codePointAt(0) ?? 0);
      expect(registry.register(wire).unwrap()).toMatchObject({
        device: deviceKey.peerId,
        role: "owner",
        partitions: [`org:${organizationId}`],
        // what the app says about a member rides in the grant, where a rule reads it
        claims: { name: "Ada" },
      });
      // attaching joined the server's own node to the organization, under its own grant
      expect(server.$grants.get(serverKey.peerId)?.partitions.map(String)).toEqual([
        `org:${organizationId}`,
      ]);

      expect(await sync.caller(auth, ada.request("/api/notes"))).toMatchObject({
        role: "owner",
        partitions: [`org:${organizationId}`],
        claims: { name: "Ada" },
      });
      expect(await sync.verifyJoin(auth)(ada.request("/sync"), organizationId)).toBe(true);
    } finally {
      await server.close();
    }
  }, 30_000);

  test("somebody who is not a member is nobody: no grant, no role, no socket", async () => {
    const { sync, auth } = start();
    const ada = await person(auth, "Ada");
    const created = await ada.call("POST", "/organization/create", { name: "Acme", slug: "acme" });
    const organizationId = idOf.parse(created.body).id;
    const server = await node();
    await sync.attach(server, auth);
    try {
      const bob = await person(auth, "Bob");
      const refused = await bob.call("POST", "/syncmesh/enroll", {
        device: deviceKey.peerId,
        organizationId,
      });
      expect(refused.status).toBe(403);
      // signed in, in no organization: the caller has no workspace to hold a role in
      expect(await sync.caller(auth, bob.request("/api/notes"))).toBeUndefined();
      expect(await sync.verifyJoin(auth)(bob.request("/sync"), organizationId)).toBe(false);
      // and with no session at all
      const anonymous = new Request(`${BASE}/api/notes`);
      expect(await sync.caller(auth, anonymous)).toBeUndefined();
      expect(await sync.verifyJoin(auth)(anonymous, organizationId)).toBe(false);
      expect((await bob.call("POST", "/syncmesh/enroll", { device: "not-a-key" })).status).toBe(
        400,
      );
    } finally {
      await server.close();
    }
  }, 30_000);

  test("a device enrolled as one person is not enrolled as another who names it", async () => {
    const { sync, auth } = start();
    const ada = await person(auth, "Ada");
    await ada.call("POST", "/organization/create", { name: "Acme", slug: "acme" });
    const server = await node();
    await sync.attach(server, auth);
    try {
      const hers = await ada.call("POST", "/syncmesh/enroll", { device: deviceKey.peerId });
      expect(hers.status).toBe(200);
      // Bob has an organization of his own, and names Ada's device: its id is on every event
      const bob = await person(auth, "Bob");
      await bob.call("POST", "/organization/create", { name: "Globex", slug: "globex" });
      const taken = await bob.call("POST", "/syncmesh/enroll", { device: deviceKey.peerId });
      expect(taken.status).toBe(409);
      expect(server.$grants.latest(deviceKey.peerId)?.account).not.toBe(undefined);
      const stillHers = await ada.call("GET", "/get-session");
      expect(server.$grants.latest(deviceKey.peerId)?.account).toBe(
        z.object({ user: idOf }).parse(stillHers.body).user.id,
      );
      // and she enrols it again as before
      expect(
        (await ada.call("POST", "/syncmesh/enroll", { device: deviceKey.peerId })).status,
      ).toBe(200);
    } finally {
      await server.close();
    }
  }, 30_000);
});
