import "./checkout.js";
import { createAccessVersion } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { parsePartitionKey } from "@syncmesh/kernel";
import { postgresDriver } from "@syncmesh/postgres";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, decodeAndVerify, signEvent } from "@syncmesh/wire";
import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import postgres from "postgres";

// Only run in the disposable cluster provisioned by postgres.sh.
const host = process.env.PGHOST;
assert(host?.startsWith("/tmp/syncmesh-pg.") && process.env.PGDATABASE === "external_acl");
const connect = () => postgres({ host, max: 1, onnotice: () => undefined });
const admin = connect();
const reader = connect();
const restart = process.argv[2] === "restart";
const scope = parsePartitionKey("workspace:test").unwrap();
const jobs = pgTable("jobs", {
  id: text().primaryKey(),
  team: text().notNull(),
  status: text().notNull(),
});
const schema = syncSchema({
  tables: {
    jobs: {
      partition: partition("workspace"),
      allow: ({ allow }) => ({ $default: allow }),
      columns: { id: t.text().primaryKey(), team: t.text(), status: t.text() },
    },
  },
});
const identity = createIdentity(new Uint8Array(32).fill(44)).unwrap();
const driver = postgresDriver(admin);
const restricted = postgresDriver(reader);
let scoped = false;
const routed = {
  ...driver,
  all: (...args: Parameters<typeof driver.all>) =>
    scoped && /^select .*from .*"jobs"/i.test(args[0])
      ? restricted.all(...args)
      : driver.all(...args),
};
const mesh = (
  await createMesh({
    schema,
    identity,
    trust: { issuer: identity.peerId, authority: identity.peerId, issuerKey: identity },
    storage: { dialect: "postgres", driver: routed },
  })
).unwrap();
const { db } = mesh.on(scope).unwrap();
const update = (i: number, status: string) =>
  db
    .update(jobs)
    .set({ status })
    .where(eq(jobs.id, "j" + i));
const generation = createAccessVersion(async () => {
  const [row] = await admin`select version from permission_version`;
  return row?.version?.toString();
});
async function bindReader() {
  await reader`set role queue_reader`;
  assert.equal((await reader`select id from jobs`).length, 0);
  await reader`select set_config('syncmesh.actor','reader',false),set_config('syncmesh.scope','workspace:wrong',false)`;
  assert.equal((await reader`select id from jobs`).length, 0);
  await reader`select set_config('syncmesh.scope',${scope},false)`;
}
const session = (selective: boolean) =>
  mesh.workspace({ partition: scope, account: "reader", selective, access: generation }).unwrap();
const start = (selective: boolean) => {
  const s = session(selective);
  const queues = Array.from({ length: 100 }, (_, i) => {
    const query = () =>
      s.db
        .select({ id: jobs.id, status: jobs.status })
        .from(jobs)
        .where(eq(jobs.team, "t" + i))
        .orderBy(jobs.id);
    return { query, view: s.live(query) };
  });
  return { s, queues };
};
async function rebuild() {
  assert(await generation.refresh());
  const readers = [start(false), start(true)];
  for (const { queues } of readers) await Promise.all(queues.map((q) => q.view.ready));
  return readers;
}
async function check(readers: ReturnType<typeof start>[]) {
  const expected =
    await admin`select id, status, team from jobs join access_list using(team) order by id`;
  for (const { queues } of readers) {
    for (const [i, { view, query }] of queues.entries()) {
      const rows = expected
        .filter((r) => r.team === "t" + i)
        .map((r) => ({ id: r.id, status: r.status }));
      assert.deepEqual(await query(), rows);
      assert.deepEqual(view.data(), rows);
    }
  }
}
try {
  if (!restart) {
    mesh.grants
      .issue({
        device: identity.peerId,
        account: "reader",
        partitions: [scope],
        validFor: Temporal.Duration.from({ hours: 1 }),
      })
      .unwrap();
    await db
      .insert(jobs)
      .values(
        Array.from({ length: 100 }, (_, i) => ({ id: "j" + i, team: "t" + i, status: "open" })),
      );
    await admin`create role queue_reader nobypassrls`;
    await admin`create table access_list(team text primary key)`;
    await admin`create table permission_version(version int not null)`;
    await admin`insert into permission_version values(1)`;
    await admin`insert into access_list select distinct team from jobs`;
    await admin`grant select on jobs,access_list to queue_reader`;
    await admin`alter table jobs enable row level security`;
    await admin`create policy allowed on jobs for select to queue_reader using (
      current_setting('syncmesh.actor',true)='reader' and
      _partition=current_setting('syncmesh.scope',true) and
      team in (select team from access_list))`;
  }
  await bindReader();
  scoped = true;
  let readers = await rebuild();
  await check(readers);
  const log = async () =>
    (await mesh.engine.eventsSince(new Map()))
      .unwrap()
      .map(({ event }) => decodeAndVerify(signEvent(event, identity).wire).unwrap().event.id);
  if (!restart) {
    await Promise.all(Array.from({ length: 8 }, (_, i) => update(i, "active" + i)));
    await check(readers);
    await db.update(jobs).set({ team: "t1" }).where(eq(jobs.id, "j0"));
    await check(readers);
    await db.delete(jobs).where(eq(jobs.id, "j0"));
    await check(readers);
    const remove = (team: string) =>
      admin.begin(async (tx) => {
        await tx`delete from access_list where team=${team}`;
        await tx`update permission_version set version=version+1`;
      });
    await remove("t2");
    for (const { queues } of readers) {
      assert.equal(queues[2]?.view.data()?.length, 1);
      assert.deepEqual(await queues[2]?.query(), []);
    }
    generation.invalidate();
    for (const { queues } of readers) assert.deepEqual(queues[2]?.view.data(), []);
    readers = await rebuild();
    await check(readers);
    const old = generation.current();
    const pid = (await reader`select pg_backend_pid() as pid`)[0]?.pid;
    assert.equal((await admin`select pg_terminate_backend(${pid}) as killed`)[0]?.killed, true);
    generation.invalidate();
    await remove("t3"); // missed wakeup
    await update(5, "offline");
    await update(6, "offline");
    await bindReader();
    readers = await rebuild();
    assert.notEqual(generation.current(), old);
    await check(readers);
    assert.equal((await log()).length, 13);
  } else {
    assert.equal((await log()).length, 13);
    assert.equal(generation.current(), "3");
    await update(4, "after-restart");
    await check(readers);
    assert.equal((await log()).length, 14);
  }
  console.log(
    JSON.stringify({
      external: true,
      restart,
      version: generation.current(),
      events: (await log()).length,
    }),
  );
} finally {
  generation.invalidate();
  await mesh.stop();
  await reader.end();
  await admin.end();
}
