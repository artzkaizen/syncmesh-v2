/**
 * A probe, not a suite: it prints what today's engine does in the offline cases of
 * `plan/api-redesign-rules.md` section 11. It asserts nothing about what should happen, and it
 * is outside every package so the repo's checks do not run it. It imports each package's source
 * by path, because nothing resolves `@syncmesh/*` from this folder.
 *
 *   bun test --conditions=@syncmesh/source plan/tool/offline-probe.test.ts
 */
import { createLink, revokeDevice } from "../../packages/engine/src/index.ts";
import { parsePartitionKey } from "../../packages/kernel/src/index.ts";
import { seed } from "../../packages/kernel/src/test-fixtures/index.ts";
import { ladder, partition, syncSchema, t } from "../../packages/schema/src/index.ts";
import { bunSqliteDriver } from "../../adapters/sqlite-bun/src/index.ts";
import { Temporal } from "../../packages/temporal/src/index.ts";
import { linkTransport, loopbackPair, type LoopbackControl } from "../../packages/transport/src/index.ts";
import { createIdentity, type Identity } from "../../packages/wire/src/index.ts";
import { test } from "bun:test";
import { eq } from "../../packages/client/node_modules/drizzle-orm";
import { sqliteTable, text } from "../../packages/client/node_modules/drizzle-orm/sqlite-core";

import { createMesh } from "../../packages/client/src/mesh.ts";
import { sqlite } from "../../packages/client/src/options.ts";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  body: text().notNull(),
  status: text().notNull(),
});
const tasks = sqliteTable("tasks", {
  id: text().primaryKey(),
  body: text().notNull(),
  stage: text().notNull(),
});
const posts = sqliteTable("posts", {
  id: text().primaryKey(),
  body: text().notNull(),
  authorId: text().notNull(),
});
const org = partition("org", { roles: ladder("admin", "member") });
const schema = () =>
  syncSchema({
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), body: t.text(), status: t.text() },
        partition: org,
        allow: ({ role, rowIs, all }) => ({
          $default: role("member"),
          // a note leaves draft once
          update: all(role("member"), rowIs({ status: "draft" })),
          delete: role("admin"),
        }),
      },
      tasks: {
        columns: { id: t.text().primaryKey(), body: t.text(), stage: t.text() },
        partition: org,
        allow: ({ role, rowIs, patchOnly, any, all }) => ({
          $default: role("member"),
          // anyone closes a task; its body is edited only while it is open
          update: any(patchOnly(["stage"]), all(role("member"), rowIs({ stage: "open" }))),
        }),
      },
      posts: {
        columns: { id: t.text().primaryKey(), body: t.text(), authorId: t.text() },
        partition: org,
        allow: ({ role, owner }) => ({
          $default: role("member"),
          // only its author edits a post
          update: owner("authorId"),
        }),
      },
    },
  });

const ISSUER = createIdentity(seed(1)).unwrap();
const A = createIdentity(seed(90)).unwrap();
const B = createIdentity(seed(120)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ACME = parsePartitionKey("org:acme").unwrap();
const MINUTES = (n: number) => Temporal.Duration.from({ minutes: n });
const DAY = Temporal.Duration.from({ days: 1 });

type Clock = { now: Temporal.Instant };

const open = async (identity: Identity, clock: Clock, more: object = {}) =>
  (
    await createMesh({
      schema: schema(),
      identity,
      now: () => clock.now,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      trust: { issuer: ISSUER.peerId, authority: ISSUER.peerId },
      ...more,
    })
  ).unwrap();
type Mesh = Awaited<ReturnType<typeof open>>;

/** The key holder, with the grant it needs to write withdrawals. */
const keyHolder = async (clock: Clock, more: object = {}) => {
  const mesh = await open(ISSUER, clock, {
    trust: { issuer: ISSUER.peerId, issuerKey: ISSUER, authority: ISSUER.peerId },
    ...more,
  });
  mesh.grants
    .issue({
      account: "acct_server",
      device: ISSUER.peerId,
      role: "admin",
      partitions: ["org:acme"],
      validFor: Temporal.Duration.from({ days: 365 }),
    })
    .unwrap();
  return mesh;
};

const access = (device: Identity, role: string, validFor: Temporal.Duration) => ({
  account: `acct_${device.peerId.slice(0, 4)}`,
  device: device.peerId,
  role,
  partitions: ["org:acme"],
  validFor,
});

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "ok",
    (failure: { cause?: { _tag?: string }; message?: string }) =>
      `refused: ${failure.cause?._tag ?? failure.message ?? "?"}`,
  );

const db = (mesh: Mesh) => mesh.on("org:acme").unwrap().db;
const rows = async (mesh: Mesh) =>
  (await db(mesh).select().from(notes).orderBy(notes.id)).map((r) => `${r.id}:${r.status}`);

/** Everything each holds goes to the other; reports what the receiver set aside. */
const meet = async (from: Mesh, to: Mesh, clock: Clock) => {
  // a real session hands grants over first; this in-process exchange does not, so the key
  // holder's own grant is handed over here
  for (const [giver, taker] of [
    [from, to],
    [to, from],
  ] as const) {
    const wire = giver.grants.wire(ISSUER.peerId);
    if (wire !== undefined) taker.grants.register(wire).unwrap();
  }
  const aside: string[] = [];
  const offTo = to.engine.onQuarantine(({ reason }) => void aside.push(`to:${reason._tag}`));
  const offFrom = from.engine.onQuarantine(({ reason }) => void aside.push(`from:${reason._tag}`));
  const link = createLink(from.engine, to.engine, { now: () => clock.now });
  const caught = await link.catchUp();
  link.close();
  offTo();
  offFrom();
  return { caught: caught.isOk() ? "ok" : `err:${caught.error._tag}`, aside };
};

const say = (label: string, value: unknown) => console.log(`${label}: ${JSON.stringify(value)}`);

/** Gives the key holder time to answer what it refused, then has each device meet it again. */
const heal = async (server: Mesh, devices: readonly Mesh[], clock: Clock) => {
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const device of devices) await meet(server, device, clock);
  }
};

test("V1 a device whose own access has run out, with nobody in reach", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const phone = await open(A, clock);
  phone.grants.register(server.grants.issue(access(A, "member", MINUTES(30))).unwrap()).unwrap();

  say("V1 write at +10 min", await outcome(db(phone).insert(notes).values({ id: "n1", body: "x", status: "draft" })));
  clock.now = T0.add(MINUTES(45));
  say("V1 write at +45 min (access ended at +30)", await outcome(db(phone).insert(notes).values({ id: "n2", body: "x", status: "draft" })));
  say("V1 can(notes.insert) at +45", phone.can("notes.insert", undefined, "org:acme"));
  say("V1 rows still readable", await rows(phone));
});

test("V2 a peer receives writes made while access was valid, after it has run out", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const phone = await open(A, clock);
  const tablet = await open(B, clock);
  const wireA = server.grants.issue(access(A, "member", MINUTES(30))).unwrap();
  const wireB = server.grants.issue(access(B, "member", DAY)).unwrap();
  for (const mesh of [phone, tablet]) {
    mesh.grants.register(wireA).unwrap();
    mesh.grants.register(wireB).unwrap();
  }
  await db(phone).insert(notes).values({ id: "n1", body: "x", status: "draft" });

  clock.now = T0.add(MINUTES(45));
  say("V2 tablet meets phone at +45", await meet(phone, tablet, clock));
  say("V2 tablet rows", await rows(tablet));

  const renewed = server.grants.renew(A.peerId, DAY);
  say("V2 renew on the key holder at +45", renewed.isOk() ? "ok" : renewed.error._tag);
  const fresh = server.grants.wire(A.peerId);
  if (fresh !== undefined) {
    tablet.grants.register(fresh).unwrap();
    phone.grants.register(fresh).unwrap();
  }
  say("V2 tablet meets phone again, holding the renewed access", await meet(phone, tablet, clock));
  say("V2 tablet rows", await rows(tablet));
  say("V2 phone write after renewal", await outcome(db(phone).insert(notes).values({ id: "n2", body: "x", status: "draft" })));
});

const settle = async (controls: readonly LoopbackControl[]) => {
  for (let round = 0; round < 12; round += 1) {
    for (const control of controls) await control.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

test("V3 renewed access carried by a device in between, over real links", async () => {
  const clock = { now: T0 };
  const upstairs = loopbackPair(); // key holder <-> tablet
  const basement = loopbackPair(); // tablet <-> phone
  const server = await keyHolder(clock, {
    transports: [linkTransport("up:server", () => upstairs.a)],
  });
  const wireA = server.grants.issue(access(A, "member", MINUTES(30))).unwrap();
  const wireB = server.grants.issue(access(B, "member", DAY)).unwrap();
  const tablet = await open(B, clock, {
    transports: [linkTransport("up:tablet", () => upstairs.b), linkTransport("down:tablet", () => basement.a)],
  });
  const phone = await open(A, clock, { transports: [linkTransport("down:phone", () => basement.b)] });
  tablet.grants.register(wireB).unwrap();
  phone.grants.register(wireA).unwrap();
  const controls = [upstairs.control, basement.control];
  await Promise.all([server.ready(), tablet.ready(), phone.ready()]);
  await settle(controls);
  say("V3 phone's access ends", phone.grants.get(A.peerId)?.expiresAt.toString());
  say("V3 tablet holds the phone's access", tablet.grants.get(A.peerId) !== undefined);

  clock.now = T0.add(MINUTES(20));
  say("V3 renew on the key holder at +20", server.grants.renew(A.peerId, DAY).isOk());
  await settle(controls);
  say("V3 tablet's copy of the phone's access now ends", tablet.grants.get(A.peerId)?.expiresAt.toString());
  say("V3 phone's own access now ends", phone.grants.get(A.peerId)?.expiresAt.toString());

  clock.now = T0.add(MINUTES(45));
  say("V3 phone write at +45, never having met the key holder", await outcome(db(phone).insert(notes).values({ id: "n1", body: "x", status: "draft" })));
  await settle(controls);
  say("V3 key holder rows", await rows(server));
  await Promise.all([server.stop(), tablet.stop(), phone.stop()]);
});

test("V4 a withdrawal heard late", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const a = await open(A, clock);
  const b = await open(B, clock);
  const wireA = server.grants.issue(access(A, "member", DAY)).unwrap();
  const wireB = server.grants.issue(access(B, "member", DAY)).unwrap();
  const wireS = server.grants.wire(ISSUER.peerId);
  for (const mesh of [a, b]) {
    mesh.grants.register(wireA).unwrap();
    mesh.grants.register(wireB).unwrap();
    if (wireS !== undefined) mesh.grants.register(wireS).unwrap();
  }
  await db(a).insert(notes).values({ id: "before", body: "x", status: "draft" });

  clock.now = T0.add(MINUTES(10));
  const withdrawn = await revokeDevice(server.engine, {
    device: A.peerId,
    partition: ACME,
    reason: "removed",
    at: clock.now,
  });
  say("V4 withdrawal written on the key holder at +10", withdrawn.isOk() ? "ok" : withdrawn.error._tag);

  clock.now = T0.add(MINUTES(20));
  say("V4 A writes at +20, not having heard", await outcome(db(a).insert(notes).values({ id: "after", body: "x", status: "draft" })));
  say("V4 B meets A before hearing", await meet(a, b, clock));
  say("V4 B rows", await rows(b));

  say("V4 B meets the key holder", await meet(server, b, clock));
  say("V4 B rows after hearing", await rows(b));
  say("V4 key holder rows", await rows(server));
  say("V4 A meets B again", await meet(b, a, clock));
  say("V4 A rows after hearing", await rows(a));
  say("V4 A writes after hearing", await outcome(db(a).insert(notes).values({ id: "later", body: "x", status: "draft" })));
  await heal(server, [b, a], clock);
  say("V4 after the key holder's correction: A, B, key holder", [await rows(a), await rows(b), await rows(server)]);
});

test("V5 two devices move one row out of draft at the same time", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const a = await open(A, clock);
  const b = await open(B, clock);
  const wires = [
    server.grants.issue(access(A, "member", DAY)).unwrap(),
    server.grants.issue(access(B, "member", DAY)).unwrap(),
  ];
  for (const mesh of [a, b]) for (const wire of wires) mesh.grants.register(wire).unwrap();
  await db(a).insert(notes).values({ id: "n1", body: "x", status: "draft" });
  await meet(a, b, clock);
  await meet(a, server, clock);

  clock.now = T0.add(MINUTES(1));
  say("V5 A: draft -> approved", await outcome(db(a).update(notes).set({ status: "approved" }).where(eq(notes.id, "n1"))));
  clock.now = T0.add(MINUTES(2));
  say("V5 B: draft -> rejected", await outcome(db(b).update(notes).set({ status: "rejected" }).where(eq(notes.id, "n1"))));

  say("V5 A meets B", await meet(a, b, clock));
  say("V5 rows A", await rows(a));
  say("V5 rows B", await rows(b));
  say("V5 key holder meets A", await meet(a, server, clock));
  say("V5 key holder meets B", await meet(b, server, clock));
  say("V5 rows key holder", await rows(server));
  say("V5 A meets key holder again", await meet(server, a, clock));
  say("V5 rows A at the end", await rows(a));
  say("V5 rows B at the end", await rows(b));
  await heal(server, [b, a], clock);
  say("V5 after the key holder's correction: A, B, key holder", [await rows(a), await rows(b), await rows(server)]);
});

test("V6 a delete made offline with an ability since taken away", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const a = await open(A, clock);
  const admin = server.grants.issue(access(A, "admin", DAY)).unwrap();
  a.grants.register(admin).unwrap();
  await db(a).insert(notes).values({ id: "n1", body: "x", status: "draft" });
  await meet(a, server, clock);

  clock.now = T0.add(MINUTES(10));
  const member = server.grants.issue(access(A, "member", DAY)).unwrap();
  say("V6 key holder now holds A as", server.grants.get(A.peerId)?.role);

  clock.now = T0.add(MINUTES(20));
  say("V6 A deletes at +20 with its old access", await outcome(db(a).delete(notes).where(eq(notes.id, "n1"))));
  say("V6 rows A", await rows(a));
  say("V6 A meets the key holder", await meet(a, server, clock));
  say("V6 rows key holder", await rows(server));
  a.grants.register(member).unwrap();
  say("V6 A meets the key holder again, holding the newer access", await meet(server, a, clock));
  say("V6 rows A at the end", await rows(a));
  say("V6 rows key holder at the end", await rows(server));
  await heal(server, [a], clock);
  say("V6 after the key holder's correction: A, key holder", [await rows(a), await rows(server)]);
});

const account = (device: Identity) => `acct_${device.peerId.slice(0, 4)}`;

test("V5b one device closes a task while another, not having heard, edits it", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const a = await open(A, clock);
  const b = await open(B, clock);
  const wires = [
    server.grants.issue(access(A, "member", DAY)).unwrap(),
    server.grants.issue(access(B, "member", DAY)).unwrap(),
  ];
  for (const mesh of [a, b]) for (const wire of wires) mesh.grants.register(wire).unwrap();
  const taskRows = async (mesh: Mesh) =>
    (await db(mesh).select().from(tasks)).map((r) => `${r.id}:${r.stage}:${r.body}`);
  await db(a).insert(tasks).values({ id: "t1", body: "first", stage: "open" });
  await meet(a, b, clock);
  await meet(a, server, clock);

  clock.now = T0.add(MINUTES(1));
  say("V5b A closes the task", await outcome(db(a).update(tasks).set({ stage: "closed" }).where(eq(tasks.id, "t1"))));
  clock.now = T0.add(MINUTES(2));
  say("V5b B edits the body, still seeing it open", await outcome(db(b).update(tasks).set({ body: "edited" }).where(eq(tasks.id, "t1"))));

  say("V5b A meets B", await meet(a, b, clock));
  say("V5b rows A", await taskRows(a));
  say("V5b rows B", await taskRows(b));
  say("V5b key holder meets A then B", [await meet(a, server, clock), await meet(b, server, clock)]);
  say("V5b rows key holder", await taskRows(server));

  await heal(server, [b, a], clock);
  say("V5b after the key holder's correction: A, B, key holder", [await taskRows(a), await taskRows(b), await taskRows(server)]);

  // the other order of arrival, on a fresh device
  const c = await open(createIdentity(seed(160)).unwrap(), clock);
  for (const wire of wires) c.grants.register(wire).unwrap();
  say("V5b a third device meets B first, then A", [await meet(b, c, clock), await meet(a, c, clock)]);
  say("V5b rows third device", await taskRows(c));
});

test("V7 a rule that names the author, and a writer who puts their own name in", async () => {
  const clock = { now: T0 };
  const server = await keyHolder(clock);
  const a = await open(A, clock);
  const b = await open(B, clock);
  const wires = [
    server.grants.issue(access(A, "member", DAY)).unwrap(),
    server.grants.issue(access(B, "member", DAY)).unwrap(),
  ];
  for (const mesh of [a, b]) for (const wire of wires) mesh.grants.register(wire).unwrap();
  const postRows = async (mesh: Mesh) =>
    (await db(mesh).select().from(posts)).map((r) => `${r.id}:${r.body}:by ${r.authorId === account(A) ? "A" : r.authorId === account(B) ? "B" : r.authorId}`);
  await db(a).insert(posts).values({ id: "p1", body: "A's post", authorId: account(A) });
  await meet(a, b, clock);
  await meet(a, server, clock);

  clock.now = T0.add(MINUTES(1));
  say("V7 B edits A's post", await outcome(db(b).update(posts).set({ body: "defaced" }).where(eq(posts.id, "p1"))));
  say("V7 B edits A's post and writes itself in as author", await outcome(db(b).update(posts).set({ body: "defaced", authorId: account(B) }).where(eq(posts.id, "p1"))));
  say("V7 key holder meets B", await meet(b, server, clock));
  say("V7 rows key holder", await postRows(server));
});
