import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { Session } from "../auth.js";

import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";

const notes = sqliteTable("notes", { id: text().primaryKey(), title: text().notNull() });
const org = partition("org", { roles: ranked("admin", "member") });
const schema = () =>
  syncSchema({
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), title: t.text() },
        partition: org,
        allow: ({ role }) => ({ $default: role("member"), delete: role("admin") }),
      },
    },
  });
const KEY = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

/** The device whose key every other believes, with whoever is signed in on it. */
const authority = async (session: Omit<Session, "expiresAt">) => {
  const mesh = (
    await createMesh({
      schema: schema(),
      identity: KEY,
      now: () => T0,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      trust: { issuer: KEY.peerId, issuerKey: KEY, authority: KEY.peerId },
    })
  ).unwrap();
  mesh.grants
    .issue({
      account: session.principal.account,
      device: KEY.peerId,
      role: "member",
      partitions: ["org:acme"],
      validFor: Temporal.Duration.from({ hours: 1 }),
    })
    .unwrap();
  mesh.auth.update({ ...session, expiresAt: null });
  return { mesh, db: mesh.on("org:acme").unwrap().db };
};
const users = async (mesh: Awaited<ReturnType<typeof authority>>["mesh"]) =>
  (await mesh.engine.eventsSince(new Map())).unwrap().map(({ event }) => event.user);

describe("what the device that holds the signing key writes (plan/decisions/D54.md)", () => {
  test("an owner's phone names its person, and the rules bind them as they bind anybody", async () => {
    const principal = { account: "ada", role: "member", claims: { name: "Ada" } };
    const { mesh, db } = await authority({ principal });
    await db.insert(notes).values({ id: "n1", title: "hers" });
    const refused = await db
      .delete(notes)
      .where(eq(notes.id, "n1"))
      .then(
        () => undefined,
        (error: Error) => error,
      );
    expect(refused).toBeDefined();
    expect(await db.select().from(notes)).toHaveLength(1);
    expect(await users(mesh)).toEqual([{ id: "ada", role: "member", claims: { name: "Ada" } }]);
    await mesh.stop();
  });

  test("the server names nobody, and no rule of the members' binds it", async () => {
    const principal = { account: "server", role: "member", claims: {} };
    const { mesh, db } = await authority({ principal, server: true });
    await db.insert(notes).values({ id: "n1", title: "its own" });
    await db.delete(notes).where(eq(notes.id, "n1"));
    expect(await db.select().from(notes)).toEqual([]);
    expect(await users(mesh)).toEqual([undefined, undefined]);
    await mesh.stop();
  });
});
