import "./checkout.js";
import { createMesh } from "@syncmesh/client/internal";
import { scopeReads, type Live } from "@syncmesh/drizzle";
import { revokeDevice } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";

const scope = parsePartitionKey("workspace:test").unwrap();
const jobs = sqliteTable("jobs", { id: text().primaryKey(), team: text().notNull() });
const schema = syncSchema({
  tables: {
    jobs: {
      partition: partition("workspace"),
      allow: ({ allow }) => ({ $default: allow }),
      columns: { id: t.text().primaryKey(), team: t.text() },
    },
  },
});
const identity = createIdentity(new Uint8Array(32).fill(17)).unwrap();
const trust = { authority: identity.peerId, issuer: identity.peerId, issuerKey: identity };
async function trial(views: number, protectedReads: boolean) {
  const mesh = (
    await createMesh({
      schema,
      identity,
      trust,
      storage: { dialect: "sqlite", driver: bunSqliteDriver(":memory:") },
    })
  ).unwrap();
  try {
    const device = identity.peerId;
    mesh.grants
      .issue({
        device,
        account: "reader",
        partitions: [scope],
        validFor: Temporal.Duration.from({ hours: 1 }),
      })
      .unwrap();
    const raw = mesh.on(scope, { as: mesh.grants.get(device)!, selective: true }).unwrap();
    await raw.db.insert(jobs).values({ id: "row", team: "0" });
    const start = performance.now();
    const handle = protectedReads
      ? mesh.workspace({ partition: scope, account: "reader", selective: true }).unwrap()
      : { db: scopeReads(raw.db, raw.read), live: raw.live };
    const watches: Live<{ id: string }>[] = [];
    for (let i = 0; i < views; i++) {
      const view = handle.live(() =>
        handle.db
          .select({ id: jobs.id })
          .from(jobs)
          .where(eq(jobs.team, String(i)))
          .orderBy(jobs.id),
      );
      await view.ready;
      watches.push(view);
    }
    const startupMs = performance.now() - start;
    const times = [];
    const passes = Math.ceil(10000 / views);
    for (let i = 0; i < 36; i++) {
      let total = 0;
      const before = performance.now();
      for (let j = 0; j < passes; j++) for (const view of watches) total += view.data()!.length;
      const elapsed = performance.now() - before;
      assert.equal(total, passes);
      if (i >= 4) times.push((elapsed * 1000000) / (passes * views));
    }
    times.sort((a, b) => a - b);
    const before = performance.now();
    (await revokeDevice(mesh.engine, { device, partition: scope, reason: "trial" })).unwrap();
    const revokeMs = performance.now() - before;
    assert.equal(watches[0]?.data()?.length, protectedReads ? 0 : 1);
    const cleanup = performance.now();
    for (const view of watches) view.release();
    console.log(
      JSON.stringify({
        views,
        protectedReads,
        startupMs,
        p50Ns: times[15],
        p95Ns: times[30],
        revokeMs,
        cleanupMs: performance.now() - cleanup,
      }),
    );
  } finally {
    await mesh.stop();
  }
}
for (const count of [100, 1000, 10000])
  for (const guarded of [false, true]) await trial(count, guarded);
