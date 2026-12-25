import "./checkout.js";
import { createAccessVersion } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { revokeDevice } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";

const jobs = sqliteTable("jobs", { id: text().primaryKey() });
const schema = syncSchema({
  tables: {
    jobs: {
      partition: partition("workspace"),
      allow: ({ allow }) => ({ $default: allow }),
      columns: { id: t.text().primaryKey() },
    },
  },
});
const scope = parsePartitionKey("workspace:test").unwrap();
const identity = createIdentity(new Uint8Array(32).fill(89)).unwrap();
const device = identity.peerId;
const trust = { authority: device, issuer: device, issuerKey: identity };

async function open(dir: string, generation: number) {
  const mesh = (
    await createMesh({
      schema,
      identity,
      trust,
      storage: { dialect: "sqlite", dir },
    })
  ).unwrap();
  try {
    if (generation === 1)
      mesh.grants
        .issue({
          account: "owner",
          device,
          partitions: [scope],
          validFor: Temporal.Duration.from({ hours: 1 }),
        })
        .unwrap();
    const access = createAccessVersion(async () => String(generation));
    const session = () => mesh.workspace({ partition: scope, account: "owner", access }).unwrap();
    assert.throws(session);
    assert(await access.refresh());
    if (generation === 3) {
      assert.throws(session);
      assert.deepEqual(await mesh.on(scope).unwrap().db.select().from(jobs), [{ id: "offline" }]);
      return;
    }
    const s = session();
    if (generation === 1) await s.write((db) => db.insert(jobs).values({ id: "offline" }));
    const view = s.live(() => s.db.select().from(jobs).orderBy(jobs.id));
    assert.deepEqual(await view.ready, [{ id: "offline" }]);
    const pending = Promise.withResolvers<string>();
    const late = s.run(() => pending.promise);
    if (generation === 1) access.invalidate();
    else
      (await revokeDevice(mesh.engine, { partition: scope, device, reason: "retired" })).unwrap();
    pending.resolve("old");
    await assert.rejects(late);
    assert.deepEqual(view.data(), []);
    assert(!s.available());
  } finally {
    await mesh.stop();
  }
}

if (isMainThread) {
  const dir = mkdtempSync(join(tmpdir(), "syncmesh-handover-"));
  try {
    for (const generation of [1, 2, 3]) {
      await new Promise<void>((resolve, reject) => {
        const worker = new Worker(import.meta.url);
        worker.onerror = (error) => {
          worker.terminate();
          reject(new Error(error.message));
        };
        worker.onmessage = ({ data }) => {
          worker.terminate();
          if (data === generation) resolve();
          else reject(new Error("worker failed " + data));
        };
        worker.postMessage({ dir, generation });
      });
    }
    console.log("Three worker generations passed");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
} else {
  self.onmessage = async ({ data }: MessageEvent<{ dir: string; generation: number }>) => {
    try {
      await open(data.dir, data.generation);
      self.postMessage(data.generation);
    } catch (error) {
      self.postMessage(String(error));
    }
  };
}
