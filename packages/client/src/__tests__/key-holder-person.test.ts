import type { PartitionKey, Procedure, RowKey } from "@syncmesh/kernel";

import { append, oplog, type OpLog } from "@syncmesh/docs/testing";
import { drizzleTable, partition, ranked, syncSchema } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { blob, sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { Session } from "../auth.js";

import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";

/** Whatever a person does on the device that holds the signing key is theirs (D54). */
const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  title: text().notNull(),
  content: blob({ mode: "buffer" }),
});
const schema = syncSchema({
  tables: {
    notes: drizzleTable(notes, {
      partition: partition("org", { roles: ranked("admin", "member", "guest") }),
      merge: { content: { id: "oplog@1" } },
      allow: ({ role }) => ({ $default: role("member"), delete: role("admin") }),
    }),
  },
});
const KEY = createIdentity(new Uint8Array(32).fill(50)).unwrap();
const PHONE = createIdentity(new Uint8Array(32).fill(51)).unwrap();
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixture names; naming rules are not under test */
const ACME = "org:acme" as PartitionKey;
const N1 = "n1" as RowKey;
const ADD = "notes.add" as Procedure;
const REMOVE = "notes.remove" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
const { name: NOTES, columnNames } = schema.tables.notes;
const HOUR = Temporal.Duration.from({ hours: 1 });
const FAST = {
  idle: Temporal.Duration.from({ milliseconds: 5 }),
  max: Temporal.Duration.from({ milliseconds: 20 }),
};

const open = async (self: typeof KEY, more: { readonly server?: true } = {}) =>
  (
    await createMesh({
      schema,
      identity: self,
      undoDepth: 5,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      documents: { adapters: [oplog()], pacing: FAST },
      trust: { issuer: KEY.peerId, authority: KEY.peerId, ...(self === KEY && { issuerKey: KEY }) },
      ...more,
    })
  ).unwrap();
type Mesh = Awaited<ReturnType<typeof open>>;

/** Ada's phone, which holds the key, with her signed in on it under `role`. */
const phone = async (role = "member") => {
  const mesh = await open(KEY);
  const wire = mesh.grants
    .issue({ account: "ada", device: KEY.peerId, role, partitions: [ACME], validFor: HOUR })
    .unwrap();
  mesh.auth.update({ principal: { account: "ada", role, claims: {} }, expiresAt: null });
  return { mesh, wire };
};
const add = (mesh: Mesh, id: string) =>
  mesh.on(ACME).unwrap().db.insert(notes).values({ id, title: "hers" });
const removes = (mesh: Mesh, id: string) =>
  mesh
    .on(ACME)
    .unwrap()
    .db.delete(notes)
    .where(eq(notes.id, id))
    .then(
      () => true,
      () => false,
    );
const log = async (mesh: Mesh) => (await mesh.engine.eventsSince(new Map())).unwrap();
const authors = async (mesh: Mesh) => (await log(mesh)).map(({ event }) => event.user?.id);

describe("a member on the phone that holds the key", () => {
  test("may not undo what she may not delete, and every device agrees", async () => {
    const { mesh, wire } = await phone();
    await add(mesh, "n1");
    expect(await removes(mesh, "n1")).toBe(false);
    const [first] = await log(mesh);
    const reverted = await mesh.revert(first!.event.id);
    expect(reverted.isErr()).toBe(true);
    // the write is still hers to take back once she may
    expect(mesh.canRevert(first!.event.id)).toBe(true);
    const other = await open(PHONE);
    other.grants.register(wire).unwrap();
    (await other.engine.receiveBatch((await log(mesh)).map(({ event }) => ({ event })))).unwrap();
    expect(other.engine.row(NOTES, N1)?.get(columnNames.title)).toBe("hers");
    expect(await authors(mesh)).toEqual(["ada"]);
    await mesh.stop();
    await other.stop();
  });

  test("an admin's undo names her", async () => {
    const { mesh } = await phone("admin");
    await add(mesh, "n1");
    const [first] = await log(mesh);
    expect((await mesh.revert(first!.event.id)).isOk()).toBe(true);
    expect(await authors(mesh)).toEqual(["ada", "ada"]);
    await mesh.stop();
  });

  test.each([
    ["her session ran out", async (mesh: Mesh) => expire(mesh)],
    ["she signed out", (mesh: Mesh) => mesh.auth.signOut()],
    [
      "nobody is signed in",
      async (mesh: Mesh) =>
        mesh.auth.update({
          principal: { account: "", claims: {} },
          expiresAt: null,
        } satisfies Session),
    ],
  ])("is still bound by the rules when %s, and still writes offline", async (_when, ends) => {
    const { mesh } = await phone();
    await add(mesh, "n1");
    await ends(mesh);
    expect(await removes(mesh, "n1")).toBe(false);
    await add(mesh, "n2");
    const [first] = await log(mesh);
    expect((await mesh.revert(first!.event.id)).isErr()).toBe(true);
    expect(await authors(mesh)).toEqual(["ada", "ada"]);
    await mesh.stop();
  });

  test("is named by a write made straight on the engine", async () => {
    const { mesh } = await phone();
    await add(mesh, "n1");
    const written = await mesh.engine.mutate(REMOVE, (tx) => tx.delete(NOTES, N1), {
      partition: ACME,
    });
    expect(written.isErr() && written.error._tag).toBe("PolicyDenied");
    await mesh.stop();
  });

  test.each([
    ["member", ["ada", "ada"]],
    ["guest", [undefined]],
  ])("a %s's document edit is judged as theirs", async (role, named) => {
    const { mesh } = await phone(role);
    // the row is the server's own where she may not write it
    const insert = { partition: ACME, ...(role === "guest" && { server: true as const }) };
    (
      await mesh.engine.mutate(
        ADD,
        (tx) =>
          tx.insert(
            NOTES,
            N1,
            new Map([
              [columnNames.id, "n1"],
              [columnNames.title, "x"],
            ]),
          ),
        insert,
      )
    ).unwrap();
    const address = { table: NOTES, key: N1, column: columnNames.content };
    const doc = await mesh.docs?.open<OpLog>(address);
    if (doc?.isOk() === true) {
      append(doc.value.value, "typed");
      expect((await doc.value.flush()).isOk()).toBe(role === "member");
    } else expect(role).toBe("guest");
    expect(await authors(mesh)).toEqual(named);
    await mesh.stop();
  });
});

const expire = (mesh: Mesh) =>
  mesh.auth.update({
    principal: { account: "ada", role: "member", claims: {} },
    expiresAt: Temporal.Now.instant().subtract({ seconds: 1 }),
  });

describe("a server with the key", () => {
  test("writes as itself with no session, and takes back somebody's write as theirs", async () => {
    const mesh = await open(KEY, { server: true });
    mesh.grants
      .issue({
        account: "server",
        device: KEY.peerId,
        role: "admin",
        partitions: [ACME],
        validFor: HOUR,
      })
      .unwrap();
    await add(mesh, "n1");
    expect(await removes(mesh, "n1")).toBe(true);
    const ada = { account: "ada", role: "member", claims: {} };
    await mesh.on(ACME, { as: ada }).unwrap().db.insert(notes).values({ id: "n2", title: "hers" });
    const last = (await log(mesh)).at(-1);
    expect((await mesh.revert(last!.event.id)).isErr()).toBe(true);
    expect(await authors(mesh)).toEqual([undefined, undefined, "ada"]);
    await mesh.stop();
  });

  test("stores nothing for nobody, nor for somebody who is not in the partition", async () => {
    const mesh = await open(KEY, { server: true });
    mesh.grants
      .issue({
        account: "server",
        device: KEY.peerId,
        role: "admin",
        partitions: [ACME],
        validFor: HOUR,
      })
      .unwrap();
    for (const as of [
      { account: "", role: "member", claims: {} },
      { account: "eve", claims: {} },
      { account: "eve", role: "member", claims: {}, partitions: ["org:globex"] },
      { account: "eve", claims: {}, roles: { "org:globex": "admin" } },
    ]) {
      const { db } = mesh.on(ACME, { as }).unwrap();
      const refused = await db
        .insert(notes)
        .values({ id: "n1", title: "x" })
        .then(
          () => undefined,
          (error: Error) => error,
        );
      expect(refused).toBeDefined();
    }
    expect(await log(mesh)).toEqual([]);
    await mesh.stop();
  });
});
