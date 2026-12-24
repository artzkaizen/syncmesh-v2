import { revokeDevices, setPolicy, workspaceAccess } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { deny } from "@syncmesh/policy";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { issueGrant, createIdentity } from "@syncmesh/wire";
import { test, expect } from "bun:test";
import { eq, ne, isNull, like } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import assert from "node:assert/strict";

import { createAccessVersion } from "../access-version.js";
import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";
import { WorkspaceWriteInterrupted } from "../workspace.js";

const owner = createIdentity(seed(2)).unwrap();
const outsider = createIdentity(seed(3)).unwrap();
const p = parsePartitionKey("workspace:one").unwrap();
const q = parsePartitionKey("workspace:two").unwrap();
const items = sqliteTable("items", {
  id: text().primaryKey(),
  queue: text(),
  title: text().notNull(),
});
const kind = partition("workspace", { roles: ranked("admin", "editor") });
const schema = syncSchema({
  tables: {
    items: {
      columns: { id: t.text().primaryKey(), queue: t.text().nullable(), title: t.text() },
      partition: kind,
      allow: ({ role }) => ({ $default: role("editor"), read: role("editor") }),
    },
  },
});
const identity = { issuer: owner.peerId, authority: owner.peerId };
const options = { account: "one", partition: p, selective: true };

async function fixture(
  afterRead?: () => Promise<void>,
  auth?: Parameters<typeof createMesh>[0]["auth"],
  pendingRemoval = () => false,
) {
  let time = Temporal.Now.instant();
  const now = () => time;
  const tick = (ms = 1) => {
    time = time.add({ milliseconds: ms });
  };
  let selects = 0;
  const raw = bunSqliteDriver(":memory:");
  const driver = {
    ...raw,
    all: async (...args: Parameters<typeof raw.all>) => {
      const rows = await raw.all(...args);
      if (/^select .*from .*"items"/i.test(args[0])) {
        selects++;
        await afterRead?.();
      }
      return rows;
    },
  };
  const mesh = (
    await createMesh({
      identity: owner,
      ...(auth && { auth }),
      schema,
      storage: sqlite({ driver }),
      trust: { ...identity, issuerKey: owner, pendingRemoval },
      now,
    })
  ).unwrap();
  const issue = (claim: string) =>
    mesh.grants
      .issue({
        account: "one",
        device: owner.peerId,
        partitions: [p, q],
        claims: { claim },
        role: "admin",
        validFor: Temporal.Duration.from({ hours: 1 }),
      })
      .unwrap();
  issue("a");
  const { db } = mesh.on(p).unwrap();
  const barrier = async () => {
    await Bun.sleep(2);
  };
  return { mesh, db, tick, issue, now, barrier, count: () => selects };
}

test("protected equality uses old and new values, shares views and drops the final listener", async () => {
  const { mesh, db, barrier, count } = await fixture();
  try {
    const s = mesh.workspace(options).unwrap();
    const query = (queue: string) => () =>
      s.db
        .select({ id: items.id, title: items.title })
        .from(items)
        .where(eq(items.queue, queue))
        .orderBy(items.id);
    const red = s.live(query("red")),
      other = s.live(query("red")),
      blue = s.live(query("blue"));
    await Promise.all([red.ready, other.ready, blue.ready]);
    const check = async () => {
      await barrier();
      expect(red.data()).toEqual(await query("red")());
      expect(blue.data()).toEqual(await query("blue")());
    };
    const n = count();
    await db.insert(items).values({ id: "a", queue: "red", title: "A" });
    await barrier();
    expect(count() - n).toBe(1);
    expect(red.data()).toEqual(other.data());
    other.release();
    other.release();
    await check();
    await db.transaction(async (tx) => {
      await tx.update(items).set({ queue: "green" }).where(eq(items.id, "a"));
      await tx.update(items).set({ queue: "blue" }).where(eq(items.id, "a"));
      await tx.insert(items).values([
        { id: "b", queue: "blue", title: "B" },
        { id: "c", queue: "red", title: "C" },
      ]);
    });
    await check();
    expect(blue.data()?.map((item) => item.id)).toEqual(["a", "b"]);
    expect(red.data()?.map((item) => item.id)).toEqual(["c"]);
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.update(items).set({ queue: "red" });
        throw new Error("cancel");
      }),
    );
    await check();
    await db.update(items).set({ queue: null }).where(eq(items.id, "c"));
    await check();
    const nulls = () => s.db.select().from(items).where(isNull(items.queue)).orderBy(items.id);
    const limited = () =>
      s.db.select().from(items).where(eq(items.queue, "blue")).orderBy(items.id).limit(1);
    const negative = () =>
      s.db.select().from(items).where(ne(items.queue, "blue")).orderBy(items.id);
    const fallbacks = [nulls, limited, negative].map((ask) => ({ ask, view: s.live(ask) }));
    await Promise.all(fallbacks.map((f) => f.view.ready));
    await db.delete(items).where(eq(items.id, "a"));
    await db.update(items).set({ queue: "red" }).where(eq(items.id, "c"));
    await check();
    for (const { ask, view } of fallbacks) {
      expect(view.data()).toEqual(await ask());
      view.release();
    }
    red.release();
    blue.release();
    const before = count();
    await db.update(items).set({ title: "done" }).where(eq(items.id, "c"));
    await barrier();
    expect(count()).toBe(before);
  } finally {
    await mesh.stop();
  }
});

test("signed policy overrides the bundle on reopen, scope and issuer are pinned", async () => {
  const { mesh, db, now } = await fixture();
  try {
    const other = mesh.workspace({ ...options, partition: q }).unwrap();
    const first = mesh.workspace(options).unwrap();
    expect(() => first.live(db.select().from(items))).toThrow("this workspace");
    expect(() => first.live(() => other.db.select().from(items))).toThrow("this workspace");
    expect(() => mesh.workspace({ ...options, account: "wrong" }).unwrap()).toThrow();
    expect(
      workspaceAccess({ ...mesh, ...identity, issuer: outsider.peerId, now }, p, owner.peerId),
    ).toBeUndefined();
    await db.insert(items).values({ id: "a", queue: "red", title: "A" });
    const watch = first.live(() =>
      first.db.select().from(items).where(eq(items.queue, "red")).orderBy(items.id),
    );
    expect(await watch.ready).toHaveLength(1);
    (await setPolicy(mesh.engine, p, { items: { $default: deny, read: deny } })).unwrap();
    expect(first.available()).toBe(false);
    expect(watch.data()).toEqual([]);
    expect(other.available()).toBe(true);
    expect(await mesh.workspace(options).unwrap().db.select().from(items)).toEqual([]);
  } finally {
    await mesh.stop();
  }
});

test("replaced claims, host membership, handover, late refresh and sleep cannot reopen a handle", async () => {
  const { mesh, db, tick, issue } = await fixture();
  try {
    const first = mesh.workspace(options).unwrap();
    tick();
    issue("b");
    expect(first.available()).toBe(false);
    let member = true;
    const pending = Promise.withResolvers<string>();
    const access = createAccessVersion(() => pending.promise);
    const old = access.refresh();
    access.invalidate();
    pending.resolve("v1");
    expect(await old).toBe(false);
    expect(() => mesh.workspace({ ...options, access }).unwrap()).toThrow();
    await access.refresh();
    const changed = mesh.workspace({ ...options, access, member: () => member }).unwrap();
    const outside = mesh.workspace({ ...options, partition: q }).unwrap();
    const query = changed.db.select().from(items);
    access.invalidate();
    await assert.rejects(async () => {
      await query;
    });
    expect(outside.available()).toBe(true);
    await access.refresh();
    expect(changed.available()).toBe(false);
    const joined = mesh
      .workspace({ ...options, dependencies: ["items"], member: () => member })
      .unwrap();
    const independent = mesh
      .workspace({ ...options, partition: q, dependencies: [{ table: "items", partition: q }] })
      .unwrap();
    member = false;
    await db.insert(items).values({ id: "x", title: "x" });
    expect(joined.available()).toBe(false);
    expect(independent.available()).toBe(true);
    const slept = mesh.workspace(options).unwrap();
    tick(3600000);
    expect(slept.available()).toBe(false);
    await assert.rejects(slept.put(new Uint8Array([5])));
  } finally {
    await mesh.stop();
  }
});

test("multi-target retries keep their cutoff and return each failed mutation", async () => {
  const { mesh, now } = await fixture();
  try {
    const at = now();
    const request = { partition: p, at, device: owner.peerId, reason: "lost" };
    const fail = { ...request, device: outsider.peerId };
    for (const status of ["committed", "held"] as const) {
      const results = await revokeDevices(mesh.engine, [request, fail]);
      expect(results.map((r) => r.status)).toEqual([status, "failed"]);
    }
  } finally {
    await mesh.stop();
  }
});

test("identical predicates stay separate for two principals and two workspaces", async () => {
  const { mesh, db, barrier } = await fixture();
  try {
    const watch = (partition: typeof p, role: string) => {
      const h = mesh
        .on(partition, { as: { account: role, role, claims: {} }, selective: true })
        .unwrap();
      const query = () => {
        const row = h.read(items);
        return h.db
          .select({ id: row.id, title: row.title })
          .from(row)
          .where(eq(row.queue, "red"))
          .orderBy(row.id);
      };
      return { query, view: h.live(query) };
    };
    const readers = [watch(p, "editor"), watch(p, "visitor"), watch(q, "editor")];
    await Promise.all(readers.map(({ view }) => view.ready));
    await db.insert(items).values({ id: "a", queue: "red", title: "A" });
    await mesh.on(q).unwrap().db.insert(items).values({ id: "b", queue: "red", title: "B" });
    await barrier();
    for (const { query, view } of readers) expect(view.data()).toEqual(await query());
    expect(readers.map(({ view }) => view.data()?.map((row) => row.id))).toEqual([
      ["a"],
      [],
      ["b"],
    ]);
    for (const { view } of readers) view.release();
  } finally {
    await mesh.stop();
  }
});

test("a missed host wakeup cannot extend a short permission lease", async () => {
  const { mesh } = await fixture();
  try {
    const access = createAccessVersion(async () => "v1", {
      maxAge: Temporal.Duration.from({ milliseconds: 100 }),
    });
    expect(await access.refresh()).toBe(true);
    const s = mesh.workspace({ ...options, access }).unwrap();
    await Bun.sleep(125);
    expect(access.current()).toBeUndefined();
    expect(s.available()).toBe(false);
    expect(() => mesh.workspace({ ...options, access }).unwrap()).toThrow();
  } finally {
    await mesh.stop();
  }
});

test("an executed SQLite read cannot publish into a later generation", async () => {
  const dispatched = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { mesh, db } = await fixture(async () => {
    dispatched.resolve();
    await resume.promise;
  });
  try {
    await db.insert(items).values({ id: "a", queue: "red", title: "secret" });
    const old = mesh.workspace(options).unwrap();
    const result = Promise.resolve(old.db.select().from(items));
    await dispatched.promise;
    old.lock();
    const next = mesh.workspace(options).unwrap();
    resume.resolve();
    await assert.rejects(result);
    expect(await next.db.select().from(items)).toHaveLength(1);
  } finally {
    resume.resolve();
    await mesh.stop();
  }
});

test("equivalent authority and directory refreshes retain readers until a real change", async () => {
  const { mesh, tick, issue, now } = await fixture();
  let version = "v1";
  const access = createAccessVersion(async () => version, {
    maxAge: Temporal.Duration.from({ seconds: 10 }),
    now,
  });
  const reasons: string[] = [];
  try {
    await access.refresh();
    const session = mesh
      .workspace({
        ...options,
        access,
        onLock: (reason) => reasons.push(reason),
      })
      .unwrap();
    const view = session.live(() => session.db.select().from(items));
    await view.ready;
    tick(5000);
    issue("a");
    expect(await access.refresh()).toBe(true);
    tick(6000);
    expect(session.available()).toBe(true);
    expect(reasons).toEqual([]);
    version = "v2";
    await access.refresh();
    expect(reasons).toEqual(["access"]);
    expect(session.available()).toBe(false);
    const newer = mesh.workspace({ ...options, access }).unwrap();
    tick(11000);
    expect(newer.available()).toBe(false);
  } finally {
    access.invalidate();
    await mesh.stop();
  }
});

test("workspace writes return their own receipts, including a lock after commit", async () => {
  const { mesh } = await fixture();
  try {
    const session = mesh.workspace(options).unwrap();
    const ids = await Promise.all(
      ["a", "b"].map((id) => session.write((db) => db.insert(items).values({ id, title: id }))),
    );
    expect(ids[0]?.[0]?.eventId).toBeDefined();
    expect(ids[0]?.[0]?.eventId).not.toEqual(ids[1]?.[0]?.eventId);
    const off = mesh.engine.onOutbound(() => session.lock());
    await assert.rejects(
      session.write((db) => db.insert(items).values({ id: "c", title: "c" })),
      (error) => error instanceof WorkspaceWriteInterrupted && error.receipts.length === 1,
    );
    off();
  } finally {
    await mesh.stop();
  }
});

test("same-millisecond retries reuse equivalent grants and expose a typed conflict on change", async () => {
  const { mesh, now } = await fixture();
  try {
    const request = {
      account: "one",
      device: owner.peerId,
      partitions: [p, q],
      claims: { claim: "a" },
      role: "admin",
      validFor: Temporal.Duration.from({ hours: 1 }),
    };
    expect(mesh.grants.issue(request).unwrap()).toEqual(mesh.grants.wire(owner.peerId)!);
    const changed = mesh.grants.issue({ ...request, role: "editor" });
    assert(changed.isErr() && changed.error._tag === "GrantClockConflict");
    expect(changed.error.retryAfter.epochMilliseconds).toBe(now().epochMilliseconds);
  } finally {
    await mesh.stop();
  }
});

test("auth renewal preserves the same screen and search, a changed actor releases both", async () => {
  const principal = { account: "one", role: "admin", claims: { claim: "a" } };
  const { mesh, db, tick, now } = await fixture(undefined, () => ({ principal, expiresAt: null }));
  const results = new Set<string>();
  const reasons: string[] = [];
  try {
    await db.insert(items).values({ id: "a", title: "secret invoice" });
    await mesh.on(q).unwrap().db.insert(items).values({ id: "b", title: "other invoice" });
    const session = mesh
      .workspace({
        ...options,
        onLock(reason) {
          results.clear();
          reasons.push(reason);
        },
      })
      .unwrap();
    const screen = session.live(() => session.db.select().from(items));
    await screen.ready;
    expect(mesh.inspect.handles().observers).toBe(1);
    const search = (text: string) =>
      session.run(() =>
        session.db
          .select()
          .from(items)
          .where(like(items.title, "%" + text + "%")),
      );
    for (const row of await search("invoice")) results.add(row.title);
    expect([...results]).toEqual(["secret invoice"]);
    mesh.auth.update({ principal, expiresAt: now().add({ seconds: 10 }) });
    tick(5000);
    mesh.auth.update({ principal: { ...principal }, expiresAt: now().add({ minutes: 1 }) });
    tick(6000);
    expect(session.available()).toBe(true);
    expect(screen.data()).toHaveLength(1);
    mesh.auth.update({ principal: { ...principal, claims: { claim: "b" } }, expiresAt: null });
    expect(reasons).toEqual(["auth"]);
    expect(results.size).toBe(0);
    await assert.rejects(search("invoice"));
    expect(screen.data()).toEqual([]);
    expect(mesh.inspect.handles().observers).toBe(0);
    expect(mesh.inspect.handles().subscriptions).toBe(0);
  } finally {
    await mesh.stop();
  }
});

test("issuer clock ahead by two seconds permits open and renewal without extending expiry", async () => {
  const { mesh, now, tick } = await fixture();
  const register = (ms: number) =>
    mesh.grants
      .register(
        issueGrant(owner, {
          device: owner.peerId,
          account: "one",
          role: "admin",
          claims: { claim: "a" },
          partitions: [p, q],
          now: now().add({ milliseconds: ms }),
          validFor: Temporal.Duration.from({ hours: 1 }),
        }),
      )
      .unwrap();
  try {
    register(2000);
    const session = mesh.workspace(options).unwrap();
    const lease = workspaceAccess({ ...mesh, ...identity, now }, p, owner.peerId);
    expect(lease?.current()).toBe(true);
    tick(5000);
    register(2000);
    expect(session.available()).toBe(true);
    expect(lease?.current()).toBe(true);
    register(300001);
    expect(session.available()).toBe(false);
    expect(mesh.workspace(options).isErr()).toBe(true);
  } finally {
    await mesh.stop();
  }
});

test("cross-partition dependencies lock idle views, and failed opens cannot dispose a live view", async () => {
  const { mesh } = await fixture();
  const reasons: string[] = [];
  const onLock = (reason: string) => reasons.push(reason);
  try {
    const live = mesh.workspace({ ...options, onLock, dependencies: ["items"] }).unwrap();
    expect(mesh.workspace({ ...options, onLock, account: "other" }).isErr()).toBe(true);
    expect(reasons).toEqual([]);
    await mesh.on(q).unwrap().db.insert(items).values({ id: "x", title: "membership" });
    expect(reasons).toEqual(["membership"]);
    expect(live.available()).toBe(false);
  } finally {
    await mesh.stop();
  }
});

test("policy, local forgetting, narrowed grants and signed withdrawal have distinct causes", async () => {
  const { mesh, now, issue, tick } = await fixture();
  const reasons: string[] = [];
  const open = () =>
    mesh.workspace({ ...options, onLock: (reason) => reasons.push(reason) }).unwrap();
  try {
    open();
    (await setPolicy(mesh.engine, p, { items: { $default: deny, read: deny } })).unwrap();
    open();
    mesh.grants.revoke(owner.peerId);
    tick();
    issue("a");
    open();
    tick();
    mesh.grants
      .issue({
        account: "one",
        device: owner.peerId,
        partitions: [q],
        role: "admin",
        validFor: Temporal.Duration.from({ hours: 1 }),
      })
      .unwrap();
    tick();
    issue("a");
    open();
    const [decision] = await revokeDevices(mesh.engine, [
      { device: owner.peerId, partition: p, at: now(), reason: "lost" },
    ]);
    expect(decision?.status).toBe("committed");
    expect(reasons).toEqual(["policy", "forgotten", "narrowed", "revoked"]);
  } finally {
    await mesh.stop();
  }
});

test("a late cutoff ends only the generation opened before a reissue", async () => {
  const { mesh, now, issue, tick, db } = await fixture();
  const reasons: string[] = [];
  try {
    await db.insert(items).values({ id: "before", title: "before" });
    const old = mesh.workspace({ ...options, onLock: (reason) => reasons.push(reason) }).unwrap();
    const view = old.live(() => old.db.select().from(items).orderBy(items.id));
    expect(await view.ready).toHaveLength(1);
    tick();
    const at = now();
    tick();
    issue("a");
    expect(old.available()).toBe(true);
    const fresh = mesh.workspace(options).unwrap();
    const [result] = await revokeDevices(mesh.engine, [
      { partition: p, device: owner.peerId, reason: "late delivery", at },
    ]);
    expect(result?.status).toBe("superseded");
    expect(reasons).toEqual(["revoked"]);
    expect(view.data()).toEqual([]);
    expect(old.available()).toBe(false);
    expect(fresh.available()).toBe(true);
    expect(mesh.workspace(options).isOk()).toBe(true);
  } finally {
    await mesh.stop();
  }
});

test("the removal journal fences renewal, and concurrent batches agree on the held cutoff", async () => {
  let pending = false;
  const { mesh, tick, now } = await fixture(undefined, undefined, () => pending);
  try {
    tick();
    pending = true;
    const request = { at: now(), partition: p, device: owner.peerId, reason: "removed" };
    tick();
    expect(mesh.grants.renew(owner.peerId, Temporal.Duration.from({ hours: 1 })).isErr()).toBe(
      true,
    );
    const results = await Promise.all([
      revokeDevices(mesh.engine, [request]),
      revokeDevices(mesh.engine, [request]),
    ]);
    expect(results.map(([r]) => r?.status)).toEqual(["committed", "held"]);
    pending = false;
    expect(mesh.workspace(options).isErr()).toBe(true);
  } finally {
    await mesh.stop();
  }
});

test("a renewal racing a journaled cutoff is reported even on retry", async () => {
  const { mesh, now, tick } = await fixture();
  try {
    tick();
    const request = { at: now(), partition: p, device: owner.peerId, reason: "lost" };
    tick(5000);
    mesh.grants.renew(owner.peerId, Temporal.Duration.from({ hours: 1 })).unwrap();
    for (let i = 0; i < 2; i++)
      expect((await revokeDevices(mesh.engine, [request]))[0]?.status).toBe("superseded");
    const [corrected] = await revokeDevices(mesh.engine, [{ ...request, at: now() }]);
    expect(corrected?.status).toBe("committed");
    expect(mesh.workspace(options).isErr()).toBe(true);
  } finally {
    await mesh.stop();
  }
});
