import { describe, expect, test } from "bun:test";
import { createAuth } from "../../packages/client/src/auth.js";
import { createBlobs } from "../../packages/client/src/blobs.js";
import { createEngine } from "../../packages/engine/src/engine.js";
import { createMemoryStateStore } from "../../packages/engine/src/state-store.js";
import { createMemoryEventStore, StoreFailure } from "../../packages/engine/src/store.js";
import { CREATE, N1, NOTES, PEER_A, PEER_B, PEER_C, column, fakeClock, row, setup, grantTo } from "../../packages/engine/src/__tests__/fixtures.js";
import { createValidator } from "../../packages/engine/src/validate.js";
import { counterValue, parsePartitionKey, readRow } from "../../packages/kernel/src/index.js";
import { syncSchema, partition, ladder, t } from "../../packages/schema/src/index.js";
import { Result } from "../../packages/result/src/index.js";
import { memoryBlobStore } from "../../packages/storage/src/blob.js";
import { localStorageEventStore } from "../../packages/storage/src/local-storage.js";
import { createHandler, httpLink, mutation } from "../../packages/orpc/src/index.js";
import { Temporal } from "../../packages/temporal/src/index.js";
import { checkpointHash, createIdentity, decodeCbor, issueCheckpoint } from "../../packages/wire/src/index.js";
import { createJoinExchange } from "../../packages/transport/src/join.js";
import { createAsked } from "../../adapters/browser/src/asked.js";

// These assertions deliberately pin observed defects, not the desired fixed behavior.
// Run separately from the normal suite: bun test ./research/syncmesh-audit-2026-10-04/reproduce.test.ts
describe("audit reproductions: current behavior", () => {
  test("a deeply nested small CBOR value throws instead of returning MalformedCbor", () => {
    const nested = new Uint8Array(100001).fill(0x81);
    nested[nested.length - 1] = 0;
    const outcome = Result.try({ try: () => decodeCbor(nested), catch: () => "threw" });
    expect(outcome.isErr()).toBe(true);
  });
  test("an invalidated browser permission cache accepts a late response", async () => {
    const pending = Promise.withResolvers<boolean>();
    const cache = createAsked<boolean>(() => {});
    expect(cache.read("can-write", () => pending.promise)).toBeUndefined();
    cache.forget();
    pending.resolve(true);
    await Promise.resolve();
    expect(cache.read("can-write", async () => false)).toBe(true);
  });
  test("a valid certificate for empty coverage authenticates a manifest claiming sequence 999", async () => {
    const authority = createIdentity(new Uint8Array(32).fill(77)).unwrap();
    const target = setup(PEER_B, 200);
    const certificate = issueCheckpoint(authority, {
      stateHash: checkpointHash([]), coverage: new Map(), now: Temporal.Instant.fromEpochMilliseconds(100),
    });
    const reports: unknown[] = [];
    const join = createJoinExchange({ engine: target.engine, send: () => {}, idPrefix: "audit", trust: authority.peerId,
      onSnapshot: report => reports.push(report) });
    join.request();
    await join.dispatch({ kind: "snap-manifest", id: "substituted", chunks: 0, rows: 0,
      at: new Map([[PEER_A, 999 as never]]), certificate });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(Number(target.engine.coverage().synced.get(PEER_A))).toBe(999);
    expect(reports).toEqual([{ rows: 0, provisional: false }]);
  });
  test("a losing insert changes the policy overlay: one batch and two batches disagree", async () => {
    const scope = parsePartitionKey("room:audit").unwrap();
    const schema = syncSchema({ tables: { notes: {
      columns: { id: t.text().primaryKey(), title: t.text(), archived: t.boolean() },
      partition: partition("room", { roles: ladder("member") }),
      allow: ({ deny, role, rowIs }) => ({ $default: deny, insert: role("member"), update: rowIs({ archived: false }) }),
    } } });
    const author = setup(PEER_A, 300);
    (await author.engine.mutate(CREATE, tx => tx.insert(NOTES, N1, row({ id: "n1", title: "old", archived: true })), { partition: scope })).unwrap();
    const stale = setup(PEER_B, 100);
    (await stale.engine.mutate(CREATE, tx => tx.insert(NOTES, N1, row({ id: "n1", title: "old", archived: false })), { partition: scope })).unwrap();
    stale.clock.set(400);
    (await stale.engine.mutate(CREATE, tx => tx.update(NOTES, N1, row({ title: "changed" })), { partition: scope })).unwrap();
    const validate = createValidator({ schema, grantFor: device => grantTo(device, [scope]) });
    const together = setup(PEER_C, 500, { validate });
    const apart = setup(PEER_C, 500, { validate });
    const seed = (await author.store.all()).unwrap();
    (await together.engine.receiveBatch(seed)).unwrap();
    (await apart.engine.receiveBatch(seed)).unwrap();
    const entries = (await stale.store.all()).unwrap();
    (await together.engine.receiveBatch(entries)).unwrap();
    for (const entry of entries) (await apart.engine.receiveBatch([entry])).unwrap();
    expect(readRow(together.engine.state(), NOTES, N1)?.get(column("title"))).toBe("changed");
    expect(readRow(apart.engine.state(), NOTES, N1)?.get(column("title"))).toBe("old");
  });
  test("an initial provider result restores a principal after sign-out", async () => {
    const pending = Promise.withResolvers<import("../../packages/client/src/auth.js").Session>();
    const now = Temporal.Instant.fromEpochMilliseconds(1000);
    const auth = createAuth({ provider: () => pending.promise, now: () => now, stopSync: async () => {} });
    await auth.signOut();
    expect(auth.principal()).toBeUndefined();
    pending.resolve({ principal: { account: "alice", claims: {} }, expiresAt: null });
    await Promise.resolve();
    expect(auth.principal()?.account).toBe("alice");
  });

  test("snapshot rows persist with old coverage; replay doubles a counter", async () => {
    const merge = new Map([[NOTES, new Map([[column("count"), "counter" as const]])]]);
    const source = setup(PEER_A, 100, { merge });
    (await source.engine.mutate(CREATE, tx => tx.insert(NOTES, N1, row({ count: { "+": 1 } })))).unwrap();
    const stateStore = createMemoryStateStore();
    const store = createMemoryEventStore();
    const target = createEngine({ peerId: PEER_B, clock: fakeClock(200), store, stateStore, merge });
    await target.installSnapshot(source.engine.snapshot());
    expect(Number(target.coverage().synced.get(PEER_A))).toBe(1);
    expect((await stateStore.loadCursors()).unwrap().synced.get(PEER_A)).toBeUndefined();
    // Model a restart using the exact persisted state. Real SQL isEmpty may differ; boot is explicit here.
    const recovered = createEngine({ peerId: PEER_B, clock: fakeClock(300), store, stateStore, merge,
      boot: { state: (await stateStore.loadAll()).unwrap(), coverage: (await stateStore.loadCursors()).unwrap(), replay: [] } });
    (await recovered.receiveBatch((await source.store.all()).unwrap())).unwrap();
    expect(counterValue(readRow(recovered.state(), NOTES, N1)!.get(column("count"))!)).toBe(2);
  });

  test("a failed atomic state commit leaves an in-memory row and cursor", async () => {
    const store = createMemoryEventStore();
    const stateStore = createMemoryStateStore();
    const failedState = { ...stateStore, commit: async () => Result.err(new StoreFailure({ message: "injected disk failure" })) };
    const engine = createEngine({ peerId: PEER_A, clock: fakeClock(100), store, stateStore: failedState,
      // Discard the scoped log on abort, just as a rolled-back SQL transaction would.
      atomic: async fn => fn({ events: createMemoryEventStore(), state: failedState }) });
    const result = await engine.mutate(CREATE, tx => tx.insert(NOTES, N1, row({ title: "uncommitted" })));
    expect(result.isErr()).toBe(true);
    expect((await store.all()).unwrap()).toHaveLength(0);
    expect(readRow(engine.state(), NOTES, N1)?.get(column("title"))).toBe("uncommitted");
    expect(Number(engine.coverage().synced.get(PEER_A))).toBe(1);
  });

  test("an offline blob put stores bytes but returns an error instead of its reference", async () => {
    const store = memoryBlobStore();
    const blobs = createBlobs({ store, transports: () => [] });
    const result = await blobs.put(new Uint8Array([1, 2, 3]));
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error._tag).toBe("NoSuchCapability");
  });

  test("a quota failure consumes a sequence that no event occupies", async () => {
    const entries = new Map<string, string>();
    let failLog = true;
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key.endsWith(".log") && failLog) throw new Error("quota");
        entries.set(key, value);
      },
    };
    const opened = (await localStorageEventStore({ storage })).unwrap();
    const engine = createEngine({ peerId: PEER_A, clock: fakeClock(100), store: opened.store });
    expect((await engine.mutate(CREATE, tx => tx.insert(NOTES, N1, row({ title: "lost" })))).isErr()).toBe(true);
    failLog = false;
    const written = (await engine.mutate(CREATE, tx => tx.insert(NOTES, N1, row({ title: "next" })))).unwrap();
    expect(Number(written.seqNum)).toBe(2);
    expect((await opened.store.all()).unwrap().map(x => Number(x.event.seqNum))).toEqual([2]);
  });

  test("request-id reuse with different input replays the first response", async () => {
    const procedures = { echo: mutation.handler(() => {}) };
    const api = { echo: (input: { tenant: string }) => Promise.resolve(Result.ok(input)) };
    // SAFETY: same structural test seam used in packages/orpc/src/__tests__/http.test.ts.
    const handler = createHandler({ procedures, api: api as never });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => handler(request) });
    try {
      const link = httpLink(`http://127.0.0.1:${server.port}`);
      expect((await link("echo", { tenant: "alice" }, { requestId: "shared" })).unwrap()).toEqual({ tenant: "alice" });
      expect((await link("echo", { tenant: "bob" }, { requestId: "shared" })).unwrap()).toEqual({ tenant: "alice" });
    } finally {
      await server.stop(true);
    }
  });
});
