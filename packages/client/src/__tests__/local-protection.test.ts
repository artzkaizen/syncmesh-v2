import { createMemoryEventStore, revokeDevice } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { relayTransport, startRelay, webSocketDial } from "@syncmesh/relay";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { sqlBlobStore, sqlEpochStore } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import {
  createIdentity,
  createSecretStoreVault,
  openLocalProtection,
  provisionLocalKey,
  durablePartitionKeys,
  createKeyRing,
  createPlaintextVault,
  verifyGrant,
  createPartitionKeys,
  decodeAndVerify,
  relayEnvelope,
} from "@syncmesh/wire";
import { test, expect } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";

import { createDrafts } from "../drafts.js";
import { createMesh } from "../mesh.js";
import { migrateLocalRecords } from "../migrate-local.js";
import { sqlite } from "../options.js";

const owner = createIdentity(seed(2)).unwrap();
const editor = createIdentity(seed(3)).unwrap();
const newcomer = createIdentity(seed(4)).unwrap();
const scope = parsePartitionKey("workspace:one").unwrap();
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: partition("workspace", { sealed: true }),
      allow: ({ allow }) => ({ $default: allow }),
    },
  },
});
const notes = sqliteTable("notes", { id: text().primaryKey(), body: text().notNull() });
const ttl = Temporal.Duration.from({ hours: 1 });
const trust = { issuer: owner.peerId, authority: owner.peerId };
const vault = () => {
  const secrets = new Map<string, string>();
  const open = () =>
    createSecretStoreVault({
      get: async (name) => secrets.get(name),
      set: async (name, value) => {
        secrets.set(name, value);
      },
    });
  return { secrets, open };
};
test("local seals protect stored drafts and blob bytes, preserve hash identity and fail closed on key loss", async () => {
  const driver = bunSqliteDriver(":memory:");
  const store = vault();
  const envelope = (await provisionLocalKey(store.open())).unwrap();
  const protection = (await openLocalProtection(store.open(), envelope, "org/owner")).unwrap();
  const drafts = createDrafts(driver, { protection });
  const blobs = (await sqlBlobStore(driver, protection)).unwrap();
  const text = "an unsynced secret";
  const bytes = new TextEncoder().encode(text);
  try {
    (await drafts.save("d", text)).unwrap();
    const hash = (await blobs.put(bytes)).unwrap();
    const keys = (await sqlEpochStore(driver, owner.peerId)).unwrap();
    const issuer = durablePartitionKeys(protection, keys, () => true);
    await issuer.advance(scope, 1);
    await issuer.advance(scope, 2);
    await assert.rejects(keys.commit(scope, 1, new Uint8Array([0])));
    const saved = (await driver.all("select value from syncmesh_drafts"))[0]?.[0];
    const raw = (await driver.all("select bytes from syncmesh.blobs"))[0]?.[0];
    assert(raw instanceof Uint8Array);
    expect(raw).not.toEqual(bytes);
    expect(saved).not.toEqual(text);
    expect(() => protection.open("blob/another", raw)).toThrow();
    protection.close();
    expect((await drafts.get("d")).isErr()).toBe(true);
    expect((await blobs.get(hash)).isErr()).toBe(true);
    const reopened = (await openLocalProtection(store.open(), envelope, "org/owner")).unwrap();
    const restored = durablePartitionKeys(
      reopened,
      (await sqlEpochStore(driver, owner.peerId)).unwrap(),
      () => true,
    );
    await restored.restore(scope, 2);
    expect(restored.keys.held()).toEqual(issuer.keys.held());
    expect((await createDrafts(driver, { protection: reopened }).get("d")).unwrap()).toBe(text);
    const again = (await sqlBlobStore(driver, reopened)).unwrap();
    expect((await again.get(hash)).unwrap()).toEqual(bytes);
    expect(await again.origin(hash)).toBe("mine");
    store.secrets.clear();
    expect((await openLocalProtection(store.open(), envelope, "org/owner")).isErr()).toBe(true);
    expect((await provisionLocalKey(createPlaintextVault())).isErr()).toBe(true);
  } finally {
    await driver.close?.();
  }
});

test("rotation survives a lost commit response and restart, preserves expiry, excludes revoked and expired devices", async () => {
  const store = vault();
  const envelope = (await provisionLocalKey(store.open())).unwrap();
  const protection = (await openLocalProtection(store.open(), envelope, "issuer")).unwrap();
  let persisted: { epoch: number; sealed: Uint8Array } | undefined;
  let interrupted = false;
  const open = () =>
    durablePartitionKeys(
      protection,
      {
        read: async () => persisted,
        commit: async (_, expected, sealed) => {
          assert.equal(expected, persisted?.epoch ?? 0);
          persisted = { epoch: expected + 1, sealed };
          if (interrupted) throw new Error("lost reply");
        },
      },
      () => true,
    );
  const ring = open();
  await ring.advance(scope, 1);
  let at = Temporal.Now.instant();
  const mesh = (
    await createMesh({
      schema,
      identity: owner,
      now: () => at,
      trust: { ...trust, issuerKey: owner, partitionKeys: ring.keys },
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();
  const issue = (id: typeof owner, validFor = ttl) =>
    mesh.grants
      .issue({ account: id.peerId, device: id.peerId, partitions: [scope], validFor })
      .unwrap();
  try {
    const before = verifyGrant(issue(owner), owner.peerId, at).unwrap();
    const former = createKeyRing(editor);
    former.learn(verifyGrant(issue(editor), owner.peerId, at).unwrap());
    issue(newcomer, Temporal.Duration.from({ milliseconds: 1 }));
    at = at.add({ milliseconds: 10 });
    (
      await revokeDevice(mesh.engine, {
        partition: scope,
        device: editor.peerId,
        at,
        reason: "removed",
      })
    ).unwrap();
    interrupted = true;
    await assert.rejects(ring.advance(scope, 2));
    expect(() => ring.keys.wrap(editor.peerId, [scope])).toThrow();
    interrupted = false;
    await ring.advance(scope, 2);
    const recovered = open();
    await recovered.restore(scope, 2);
    expect(recovered.keys.held()).toEqual(ring.keys.held());
    await assert.rejects(recovered.advance(scope, 1));
    const wires = mesh.grants.redistribute(scope).unwrap();
    expect(wires).toHaveLength(1);
    const next = verifyGrant(wires[0]!, owner.peerId, at).unwrap();
    expect(next.device).toBe(owner.peerId);
    expect(next.expiresAt.equals(before.expiresAt)).toBe(true);
    const current = createKeyRing(owner);
    current.learn(next);
    const data = new Uint8Array([3, 5]),
      aad = new Uint8Array([1]);
    const sealed = current.crypto().seal!(scope, data, aad)!;
    expect(former.crypto().open!(scope, sealed, aad)).toBeUndefined();
    const admitted = createKeyRing(newcomer);
    admitted.learn(verifyGrant(issue(newcomer), owner.peerId, at).unwrap());
    expect(admitted.crypto().open!(scope, sealed, aad)).toEqual(data);
    expect(admitted.keyAt(scope, 1)).toEqual(current.keyAt(scope, 1));
    persisted = undefined;
    await assert.rejects(open().restore(scope, 1));
    await assert.rejects(open().advance(scope, 2));
  } finally {
    await mesh.stop();
  }
});

test("real relay carries opaque catch-up and live writes while the authorized SQLite replica reads both", async () => {
  const store = createMemoryEventStore();
  const relay = await startRelay(0, { store, versions: [4] });
  const transport = () => relayTransport({ dial: webSocketDial(relay.url) });
  const writer = (
    await createMesh({
      identity: owner,
      schema,
      trust: {
        ...trust,
        issuerKey: owner,
        partitionKeys: createPartitionKeys({ sealed: () => true }),
      },
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();
  const reader = (
    await createMesh({
      identity: editor,
      schema,
      trust,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();
  try {
    for (const id of [owner, editor])
      reader.grants
        .register(
          writer.grants
            .issue({ device: id.peerId, account: "a", partitions: [scope], validFor: ttl })
            .unwrap(),
        )
        .unwrap();
    const db = writer.on(scope).unwrap().db;
    await db.insert(notes).values({ id: "1", body: "offline" });
    (await writer.transports.add(transport())).unwrap();
    (await reader.transports.add(transport())).unwrap();
    const session = reader.workspace({ partition: scope, account: "a" }).unwrap();
    const view = session.live(() => session.db.select().from(notes).orderBy(notes.id));
    await view.ready;
    async function waitFor(n: number) {
      for (let i = 0; i < 200 && view.data()?.length !== n; i++) await Bun.sleep(10);
      expect(view.data()?.length).toBe(n);
    }
    await waitFor(1);
    await db.insert(notes).values({ id: "2", body: "online" });
    await waitFor(2);
    expect(view.data()?.map((r) => r.body)).toEqual(["offline", "online"]);
    const held = (await store.all()).unwrap();
    expect(held).toHaveLength(2);
    for (const entry of held) {
      const event = decodeAndVerify(relayEnvelope(entry)!).unwrap().event;
      expect(event.sealed).toBe(true);
      expect(event.changes).toEqual([]);
    }
  } finally {
    await reader.stop();
    await writer.stop();
    await relay.stop();
  }
});

test("fresh-store migration rotates record keys, preserves TTL and origin, and rolls back a wrong key", async () => {
  const [raw, first, second] = [
    bunSqliteDriver(":memory:"),
    bunSqliteDriver(":memory:"),
    bunSqliteDriver(":memory:"),
  ];
  const store = vault();
  const envelope = (await provisionLocalKey(store.open())).unwrap();
  const next = (await openLocalProtection(store.open(), envelope, "local")).unwrap();
  const replacement = (await provisionLocalKey(store.open())).unwrap();
  const rotated = (await openLocalProtection(store.open(), replacement, "local")).unwrap();
  try {
    const drafts = createDrafts(raw);
    (await drafts.save("work", "draft", { ttl })).unwrap();
    const original = (await sqlBlobStore(raw)).unwrap();
    const data = new Uint8Array([99, 98]);
    const hash = (await original.put(data)).unwrap();
    const inaccessible = (await sqlBlobStore(raw, next)).unwrap();
    expect(await inaccessible.has(hash)).toBe(false);
    expect((await inaccessible.put(data)).isErr()).toBe(true);
    expect((await original.get(hash)).unwrap()).toEqual(data);
    (
      await migrateLocalRecords({
        source: raw,
        destination: first,
        next,
        drafts: true,
        blobs: true,
      })
    ).unwrap();
    const ring = durablePartitionKeys(
      next,
      (await sqlEpochStore(first, owner.peerId)).unwrap(),
      () => true,
    );
    await ring.advance(scope, 1);
    const rotate = {
      source: first,
      destination: second,
      previous: next,
      next: rotated,
      drafts: true,
      blobs: true,
      issuer: owner.peerId,
    };
    expect((await migrateLocalRecords({ ...rotate, previous: rotated })).isErr()).toBe(true);
    expect((await migrateLocalRecords(rotate)).unwrap()).toEqual({
      drafts: 1,
      blobs: 1,
      epochs: 1,
    });
    expect((await migrateLocalRecords(rotate)).isErr()).toBe(true);
    next.close();
    rotated.close();
    const reopened = (await openLocalProtection(store.open(), replacement, "local")).unwrap();
    expect((await createDrafts(second, { protection: reopened }).get("work")).unwrap()).toBe(
      "draft",
    );
    expect(await second.all("SELECT expires_at FROM syncmesh_drafts")).toEqual(
      await raw.all("SELECT expires_at FROM syncmesh_drafts"),
    );
    const copied = (await sqlBlobStore(second, reopened)).unwrap();
    expect((await copied.get(hash)).unwrap()).toEqual(data);
    expect(await copied.origin(hash)).toBe("mine");
    const keys = durablePartitionKeys(
      reopened,
      (await sqlEpochStore(second, owner.peerId)).unwrap(),
      () => true,
    );
    await keys.restore(scope, 1);
    expect(keys.keys.held()).toEqual(ring.keys.held());
    reopened.close();
  } finally {
    next.close();
    rotated.close();
    for (const driver of [raw, first, second]) await driver.close?.();
  }
});
