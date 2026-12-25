import "./checkout.js";
import type { Live } from "@syncmesh/drizzle";

import { createMesh } from "@syncmesh/client/internal";
import { revokeDevice, revokedAt } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { postgresDriver } from "@syncmesh/postgres";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, decodeAndVerify, issueGrant, signEvent } from "@syncmesh/wire";
import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import postgres from "postgres";

const views = Number(process.argv[2]);
const mode = process.argv[3];
const selective = mode === "selective";
assert([100, 1000, 10000].includes(views) && (mode === "stock" || selective));
const host = process.env.PGHOST;
assert(
  host?.startsWith("/tmp/syncmesh-pg.") && process.env.PGDATABASE === `trial_${views}_${mode}`,
);
const sql = postgres({ host, max: 1, onnotice: () => undefined });
const driver = postgresDriver(sql);
let probes = 0;
const read = driver.all;
const counted = {
  ...driver,
  all: async (...args: Parameters<typeof read>) => {
    if (!args[1]?.includes("barrier") && /from "jobs"/i.test(args[0])) probes++;
    return read(...args);
  },
};
const jobs = pgTable("jobs", {
  id: text().primaryKey(),
  team: text().notNull(),
  status: text().notNull(),
});
const scope = parsePartitionKey("workspace:scale").unwrap();
const schema = syncSchema({
  tables: {
    jobs: {
      partition: partition("workspace", { roles: ranked("editor") }),
      allow: ({ role }) => ({ $default: role("editor") }),
      columns: { id: t.text().primaryKey(), team: t.text(), status: t.text() },
    },
  },
});
const identity = createIdentity(new Uint8Array(32).fill(17)).unwrap();
let instant = Temporal.Instant.from("2026-01-01T00:00:00Z");
const mesh = (
  await createMesh({
    schema,
    now: () => instant,
    identity,
    trust: { issuer: identity.peerId, issuerKey: identity, authority: identity.peerId },
    storage: { dialect: "postgres", driver: counted },
  })
).unwrap();
const request = {
  device: identity.peerId,
  account: "reader",
  role: "editor",
  partitions: [scope],
  validFor: Temporal.Duration.from({ hours: 1 }),
};
const restart = process.argv[4] === "restart";
if (restart) {
  assert.equal(
    revokedAt(mesh.engine, scope, identity.peerId)?.epochMilliseconds,
    instant.epochMilliseconds,
  );
  const old = issueGrant(identity, { ...request, now: instant });
  const registered = mesh.grants.register(old);
  if (registered.isOk())
    assert.throws(() =>
      mesh.workspace({ partition: scope, account: "reader", selective }).unwrap(),
    );
  instant = instant.add({ milliseconds: 1 });
}
mesh.grants.issue(request).unwrap();
const session = mesh.workspace({ partition: scope, account: "reader", selective }).unwrap();
const { live } = session;
const { db } = mesh.on(scope, { as: { account: "reader", role: "editor", claims: {} } }).unwrap();
const watches: Live<{ id: string; status: string }>[] = [];
const signed: string[] = [];
const digest = createHash("sha256");
mesh.engine.onOutbound((event) => {
  const wire = signEvent(event, identity).wire;
  digest.update(wire);
  signed.push(decodeAndVerify(wire).unwrap().event.id);
});
const backend = String((await sql`SELECT pg_backend_pid() AS pid`)[0]?.pid);
function usage() {
  const [rss, time] = execFileSync("ps", ["-p", backend, "-o", "rss=,time="], { encoding: "utf8" })
    .trim()
    .split(/\s+/);
  const cpu = process.cpuUsage();
  return {
    backendMiB: Number(rss) / 1024,
    backendMs: time!.split(":").reduce((n, x) => n * 60 + Number(x), 0) * 1000,
    bunMiB: process.memoryUsage().rss / 1048576,
    bunMs: (cpu.user + cpu.system) / 1000,
  };
}
try {
  if (restart) {
    const began = performance.now();
    const rows = await session.db.select().from(jobs).orderBy(jobs.id);
    assert.equal(rows.length, views - 1);
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const team = groups.get(row.team) ?? [];
      team.push(row);
      groups.set(row.team, team);
    }
    for (let i = 0; i < views; i++) {
      const team = "t" + i;
      const view = live(() =>
        session.db.select().from(jobs).where(eq(jobs.team, team)).orderBy(jobs.id),
      );
      watches.push(view);
      assert.deepEqual(await view.ready, groups.get(team) ?? []);
    }
    const reopenMs = performance.now() - began;
    await sql.end();
    session.lock();
    assert(watches.every((view) => view.data()?.length === 0));
    console.log(JSON.stringify({ mode, views, restart: true, reopenMs, disconnected: true }));
  } else {
    await sql`create index queue on jobs(team,id)`;
    const expected = Array.from({ length: views }, (_, n) => ({
      id: "j" + n,
      team: "t" + n,
      status: "open",
    }));
    for (let i = 0; i < views; i += 100) await db.insert(jobs).values(expected.slice(i, i + 100));
    await sql`analyze jobs`;
    const started = performance.now();
    for (const { team } of expected) {
      const view = live(() =>
        session.db
          .select({ id: jobs.id, status: jobs.status })
          .from(jobs)
          .where(eq(jobs.team, team))
          .orderBy(jobs.id),
      );
      watches.push(view);
      await view.ready;
    }
    const startupMs = performance.now() - started;
    const check = () => {
      for (const [i, view] of watches.entries()) {
        const rows = view.data();
        assert(
          rows?.length === 1 &&
            rows[0]?.id === expected[i]?.id &&
            rows[0]?.status === expected[i]?.status,
        );
      }
    };
    check();
    async function step(i: number) {
      const target = expected[(i * 7919 + 19) % views]!;
      target.status = "edit" + i;
      const start = performance.now();
      await db.update(jobs).set({ status: target.status }).where(eq(jobs.id, target.id));
      await new Promise((resolve) => setImmediate(resolve));
      await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, "barrier"));
      const elapsed = performance.now() - start;
      check();
      return elapsed;
    }
    for (let i = 0; i < 4; i++) await step(i);
    probes = 0;
    const before = usage();
    const times = [];
    for (let i = 4; i < 36; i++) times.push(await step(i));
    const after = usage();
    times.sort((a, b) => a - b);
    assert.equal(probes, 32 * (selective ? 1 : views));
    assert.equal(signed.length, views / 100 + 36);
    assert.deepEqual(
      (await session.db.select().from(jobs))
        .slice()
        .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))),
      expected,
    );
    const sha256 = digest.copy().digest("hex");
    const baseline = host + "/signed-" + views;
    if (selective) assert.equal(sha256, readFileSync(baseline, "utf8"));
    else writeFileSync(baseline, sha256);
    const measured = probes - 1;
    const mixed = performance.now();
    const barrier = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await session.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, "barrier"));
      await new Promise((resolve) => setImmediate(resolve));
      const full = await session.db.select().from(jobs).orderBy(jobs.id);
      const grouped = new Map<string, { id: string; status: string }[]>();
      for (const { team, id, status } of full) {
        const bucket = grouped.get(team) ?? [];
        bucket.push({ id, status });
        grouped.set(team, bucket);
      }
      for (const [i, v] of watches.entries())
        assert.deepEqual(v.data(), grouped.get("t" + i) ?? []);
    };
    await session.write((tx) => tx.update(jobs).set({ team: "t1" }).where(eq(jobs.id, "j0")));
    await barrier();
    await session.write((tx) => tx.delete(jobs).where(eq(jobs.id, "j1")));
    await barrier();
    await Promise.all(
      ["j2", "j3"].map((id) =>
        session.write((tx) => tx.update(jobs).set({ status: "concurrent" }).where(eq(jobs.id, id))),
      ),
    );
    await barrier();
    const mixedMs = performance.now() - mixed;
    const mixedHash = digest.copy().digest("hex");
    if (selective) assert.equal(mixedHash, readFileSync(baseline + "-mixed", "utf8"));
    else writeFileSync(baseline + "-mixed", mixedHash);
    const revoked = performance.now();
    (
      await revokeDevice(mesh.engine, {
        partition: scope,
        device: identity.peerId,
        reason: "trial",
        at: instant,
      })
    ).unwrap();
    const revokeMs = performance.now() - revoked;
    assert(!session.available());
    for (const view of watches) assert.deepEqual(view.data(), []);
    const cleanup = performance.now();
    for (const view of watches) view.release();
    const cleanupMs = performance.now() - cleanup;
    console.log(
      JSON.stringify({
        mode,
        sha256,
        views,
        probes: measured,
        mixedMs,
        mixedHash,
        revokeMs,
        authorized: true,
        trial: process.env.TRIAL ?? "1",
        events: signed.length,
        p50Ms: times[15],
        p95Ms: times[30],
        startupMs,
        cleanupMs,
        bunMsPerWrite: (after.bunMs - before.bunMs) / 32,
        backendMsPerWrite: (after.backendMs - before.backendMs) / 32,
        backendMiB: after.backendMiB,
        bunMiB: after.bunMiB,
      }),
    );
  }
} finally {
  await mesh.stop();
  if (!restart) await sql.end();
}
