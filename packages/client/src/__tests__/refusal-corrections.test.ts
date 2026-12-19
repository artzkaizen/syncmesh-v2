import { createLink, revokeDevice } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, type Identity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";

const tasks = sqliteTable("tasks", {
  id: text().primaryKey(),
  body: text().notNull(),
  stage: text().notNull(),
});
const org = partition("org", { roles: ladder("admin", "member") });
const schema = () =>
  syncSchema({
    tables: {
      tasks: {
        columns: { id: t.text().primaryKey(), body: t.text(), stage: t.text() },
        partition: org,
        allow: ({ role, rowIs, patchOnly, any, all }) => ({
          $default: role("member"),
          // anyone closes a task; its body is edited only while it is open
          update: any(patchOnly(["stage"]), all(role("member"), rowIs({ stage: "open" }))),
          delete: role("admin"),
        }),
      },
    },
  });

const KEY_HOLDER = createIdentity(seed(1)).unwrap();
const ADA = createIdentity(seed(90)).unwrap();
const BEN = createIdentity(seed(120)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ACME = parsePartitionKey("org:acme").unwrap();
const DAY = Temporal.Duration.from({ days: 1 });
const MINUTES = (n: number) => Temporal.Duration.from({ minutes: n });

interface Clock {
  now: Temporal.Instant;
}

const open = async (identity: Identity, clock: Clock, issuerKey?: Identity) =>
  (
    await createMesh({
      schema: schema(),
      identity,
      now: () => clock.now,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      trust:
        issuerKey === undefined
          ? { issuer: KEY_HOLDER.peerId, authority: KEY_HOLDER.peerId }
          : { issuer: KEY_HOLDER.peerId, authority: KEY_HOLDER.peerId, issuerKey },
    })
  ).unwrap();
type Mesh = Awaited<ReturnType<typeof open>>;

const access = (device: Identity, role: string) => ({
  account: `acct_${device.peerId.slice(0, 4)}`,
  device: device.peerId,
  role,
  partitions: ["org:acme"],
  validFor: DAY,
});

/** The key holder and two members' devices, every device holding every grant. */
const room = async (roles: { readonly ada: string; readonly ben: string }) => {
  const clock = { now: T0 };
  const server = await open(KEY_HOLDER, clock, KEY_HOLDER);
  const ada = await open(ADA, clock);
  const ben = await open(BEN, clock);
  const wires = [
    server.grants.issue(access(KEY_HOLDER, "admin")).unwrap(),
    server.grants.issue(access(ADA, roles.ada)).unwrap(),
    server.grants.issue(access(BEN, roles.ben)).unwrap(),
  ];
  for (const device of [ada, ben]) for (const wire of wires) device.grants.register(wire).unwrap();
  return { clock, server, ada, ben };
};

const db = (mesh: Mesh) => mesh.on("org:acme").unwrap().db;
const rows = async (mesh: Mesh) =>
  (await db(mesh).select().from(tasks).orderBy(tasks.id)).map(
    (row) => `${row.id}:${row.stage}:${row.body}`,
  );

/** Each hands the other everything it holds. */
const meet = async (a: Mesh, b: Mesh, clock: Clock) => {
  const link = createLink(a.engine, b.engine, { now: () => clock.now });
  (await link.catchUp()).unwrap();
  link.close();
};

/** Lets the key holder answer what it refused, then has each device meet it again. */
const heal = async (server: Mesh, devices: readonly Mesh[], clock: Clock) => {
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const device of devices) await meet(server, device, clock);
  }
};

describe("a write the key holder refuses is taken back out everywhere (D52)", () => {
  test("a member removed while out of reach: what they wrote afterwards leaves every device", async () => {
    const { clock, server, ada, ben } = await room({ ada: "member", ben: "member" });
    await db(ada).insert(tasks).values({ id: "before", body: "x", stage: "open" });

    clock.now = T0.add(MINUTES(10));
    (
      await revokeDevice(server.engine, {
        device: ADA.peerId,
        partition: ACME,
        reason: "removed",
        at: clock.now,
      })
    ).unwrap();

    // Ada has not heard, and neither has Ben: he takes what she writes
    clock.now = T0.add(MINUTES(20));
    await db(ada).insert(tasks).values({ id: "after", body: "x", stage: "open" });
    await meet(ada, ben, clock);
    expect(await rows(ben)).toEqual(["after:open:x", "before:open:x"]);

    await meet(ben, server, clock);
    await heal(server, [ben, ada], clock);
    for (const mesh of [server, ben, ada]) expect(await rows(mesh)).toEqual(["before:open:x"]);
    expect(server.corrections.all().map((fixed) => fixed.reason)).toEqual(["GrantRevoked"]);
  });

  test("one closes a task while another, not having heard, edits it: the edit leaves its own device", async () => {
    const { clock, server, ada, ben } = await room({ ada: "member", ben: "member" });
    await db(ada).insert(tasks).values({ id: "t1", body: "first", stage: "open" });
    await meet(ada, ben, clock);
    await meet(ada, server, clock);

    clock.now = T0.add(MINUTES(1));
    await db(ada).update(tasks).set({ stage: "closed" }).where(eq(tasks.id, "t1"));
    clock.now = T0.add(MINUTES(2));
    await db(ben).update(tasks).set({ body: "edited" }).where(eq(tasks.id, "t1"));

    // allowed where it was made: Ben still saw the task open
    expect(await rows(ben)).toEqual(["t1:open:edited"]);
    await meet(ada, server, clock);
    await meet(ben, server, clock);

    await heal(server, [ben, ada], clock);
    for (const mesh of [server, ben, ada]) expect(await rows(mesh)).toEqual(["t1:closed:first"]);
  });

  test("a delete made with a role since lowered: the row comes back on the device that deleted it", async () => {
    const { clock, server, ada } = await room({ ada: "admin", ben: "member" });
    await db(ada).insert(tasks).values({ id: "t1", body: "kept", stage: "open" });
    await meet(ada, server, clock);

    clock.now = T0.add(MINUTES(10));
    const lowered = server.grants.issue(access(ADA, "member")).unwrap();

    clock.now = T0.add(MINUTES(20));
    await db(ada).delete(tasks).where(eq(tasks.id, "t1"));
    expect(await rows(ada)).toEqual([]);

    await meet(ada, server, clock);
    ada.grants.register(lowered).unwrap();
    await heal(server, [ada], clock);
    for (const mesh of [server, ada]) expect(await rows(mesh)).toEqual(["t1:open:kept"]);
  });

  test("an update that arrives before its row is not corrected: it is taken when the row lands", async () => {
    const { clock, server, ada, ben } = await room({ ada: "member", ben: "member" });
    await db(ada).insert(tasks).values({ id: "t1", body: "first", stage: "open" });
    await meet(ada, ben, clock);
    clock.now = T0.add(MINUTES(1));
    await db(ben).update(tasks).set({ body: "edited" }).where(eq(tasks.id, "t1"));

    // the key holder hears Ben's edit before Ada's insert
    await meet(ben, server, clock);
    await heal(server, [ben, ada], clock);
    expect(server.corrections.all()).toEqual([]);
    for (const mesh of [server, ben, ada]) expect(await rows(mesh)).toEqual(["t1:open:edited"]);
  });
});
