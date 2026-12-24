import "./checkout.js";
import type { SqliteMeshDb } from "@syncmesh/drizzle";

import { createMesh } from "@syncmesh/client/internal";
import {
  type Engine,
  revokeDevice,
  revokedAt,
  workspaceAccess,
  noticeChallenge,
  proveNotice,
  openNotice,
  applyNotice,
} from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import {
  noticeEndpoint,
  recoverNotice,
  relayTransport,
  startRelay,
  webSocketDial,
} from "@syncmesh/relay";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";
import { createIdentity, signEvent } from "@syncmesh/wire";
import { test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
// Synthetic unsealed workspace. A device purges the partition when it learns of its own withdrawal.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const workspace = partition("workspace", { roles: ranked("owner", "editor") });
const scope = parsePartitionKey("workspace:sample").unwrap();
const jobs = sqliteTable("jobs", {
  id: text().primaryKey(),
  team: text().notNull(),
  status: text().notNull(),
});
const schema = () =>
  syncSchema({
    tables: {
      jobs: {
        columns: {
          id: t.text().primaryKey(),
          team: t.text(),
          status: t.text(),
        },
        partition: workspace,
        allow: ({ role }) => ({
          $default: role("editor"),
          read: role("editor"),
        }),
      },
    },
  });
const identity = () => createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
const issuer = identity(),
  editor = identity(),
  other = identity();
const ttl = Temporal.Duration.from({ hours: 1 });

const transport = (url: string, name: string) =>
  relayTransport({
    name,
    // Model an uncooperative client that ignores the policy close and keeps redialling.
    dial: async () => {
      const socket = await webSocketDial(url)();
      return { ...socket, onClose: (cb: () => void) => socket.onClose(() => cb()) };
    },
    reconnectMs: 30,
    maxReconnectMs: 100,
  });
async function until(predicate: () => boolean, label: string) {
  const limit = performance.now() + 5000;
  while (!predicate()) {
    assert.ok(performance.now() < limit, label);
    await Bun.sleep(10);
  }
}
const elsewhere = parsePartitionKey("workspace:elsewhere").unwrap();
const target = { authority: issuer.peerId, device: editor.peerId, partition: scope };
const query = (db: Pick<SqliteMeshDb, "select">) =>
  db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(eq(jobs.team, "red"))
    .orderBy(jobs.id);

// A separate loopback endpoint for one known target. No relay session or grant is required.
async function retrieve(engine: Engine) {
  const challenge = noticeChallenge(engine, issuer, target).unwrap();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "GET") return new Response(challenge.nonce.slice());
      try {
        const wire = (await challenge.answer(new Uint8Array(await request.arrayBuffer()))).unwrap();
        return wire ? new Response(wire.slice()) : new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 403 });
      }
    },
  });
  try {
    const nonce = new Uint8Array(await (await fetch(server.url)).arrayBuffer());
    const post = (body: Uint8Array) => fetch(server.url, { method: "POST", body: body.slice() });
    assert.equal((await post(other.sign(nonce))).status, 403);
    const proof = proveNotice(editor, target, nonce).unwrap();
    const reply = await post(proof);
    assert.equal(reply.status, 200);
    assert.equal((await post(proof)).status, 403);
    return openNotice(editor, target, nonce, new Uint8Array(await reply.arrayBuffer())).unwrap();
  } finally {
    await server.stop(true);
  }
}

for (const mode of ["control", "session", "relay", "combined"])
  test(
    "native " + mode,
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "native-revocation-"));
      const secured = mode === "relay" || mode === "combined";
      const protectedReads = mode === "session" || mode === "combined";
      async function open(owner: boolean) {
        return (
          await createMesh({
            schema: schema(),
            identity: owner ? issuer : editor,
            trust: {
              issuer: issuer.peerId,
              authority: issuer.peerId,
              ...(owner && { issuerKey: issuer }),
            },
            storage: { dialect: "sqlite", dir: join(directory, owner ? "authority" : "device") },
          })
        ).unwrap();
      }
      let a = await open(true);
      let b = await open(false);
      const relays: Awaited<ReturnType<typeof startRelay>>[] = [];
      const denied = new Set<string>();
      const issue = (owner: boolean, validFor = ttl) =>
        a.grants
          .issue({
            account: owner ? "owner" : "editor",
            device: owner ? issuer.peerId : editor.peerId,
            role: owner ? "owner" : "editor",
            partitions: [scope, elsewhere],
            validFor,
          })
          .unwrap();
      const session = (selective = false) =>
        b
          .workspace({
            account: "editor",
            partition: scope,
            selective,
            transports: relays.map((_, i) => "host" + i),
          })
          .unwrap();
      try {
        issue(true);
        const original = issue(false);
        for (const wire of a.grants.allWires()) b.grants.register(wire).unwrap();
        for (let i = 0; i < (mode === "combined" ? 2 : 1); i++) {
          const name = "host" + i;
          const relay = await startRelay(0, {
            dataDir: join(directory, name),
            ...(secured && {
              authorize: (_room: string, peer: typeof issuer.peerId) => {
                const lease = workspaceAccess(
                  {
                    engine: a.engine,
                    grants: a.grants,
                    issuer: issuer.peerId,
                    authority: issuer.peerId,
                  },
                  scope,
                  peer,
                );
                if (!lease && peer === editor.peerId) denied.add(name);
                return lease ?? "denied";
              },
            }),
          });
          relays.push(relay);
          (await a.transports.add(transport(relay.url, name))).unwrap();
          (await b.transports.add(transport(relay.url, name))).unwrap();
        }
        const db = a.on(scope).unwrap().db;
        await db.insert(jobs).values({ id: "x", team: "red", status: "open" });
        const raw = b.on(scope, { as: { account: "editor", role: "editor", claims: {} } }).unwrap();
        const direct = () => {
          const row = raw.read(jobs);
          return raw.db
            .select({ id: row.id, status: row.status })
            .from(row)
            .where(eq(row.team, "red"))
            .orderBy(row.id);
        };
        const sessions = protectedReads ? [session(), session(true)] : [];
        const views = protectedReads
          ? sessions.map((s) => s.live(() => query(s.db)))
          : [raw.live(direct), b.on(scope, { selective: true }).unwrap().live(direct)];
        const displayed = new Map<number, string | undefined>();
        views.forEach((v, i) => v.subscribe((rows) => displayed.set(i, rows[0]?.status)));
        await Promise.all(views.map((v) => v.ready));
        await until(() => views.every((v) => v.data()?.[0]?.status === "open"), "initial");
        const untouched = b.workspace({ partition: elsewhere, account: "editor" }).unwrap();
        const unrelated = (
          await revokeDevice(a.engine, { ...target, device: other.peerId, reason: "other" })
        ).unwrap();
        await until(() => !!revokedAt(b.engine, scope, other.peerId), "other");
        const active = sessions[0];
        if (active)
          await active.write((writer) =>
            writer.update(jobs).set({ status: "active" }).where(eq(jobs.id, "x")),
          );
        else await raw.db.update(jobs).set({ status: "active" }).where(eq(jobs.id, "x"));
        const owner = a.on(scope).unwrap();
        const owned = owner.live(() => db.select().from(jobs));
        await owned.ready;
        await until(
          () =>
            views.every((v) => v.data()?.[0]?.status === "active") &&
            owned.data()?.[0]?.status === "active",
          "edit",
        );
        const late = Promise.withResolvers<string>();
        const pending = active?.run(() => late.promise);
        const stale = active && query(active.db);
        const revoked = (await revokeDevice(a.engine, { ...target, reason: "lost" })).unwrap();
        const renewal = a.grants.renew(editor.peerId, ttl);
        assert(renewal.isErr() && renewal.error._tag === "DeviceRevoked");
        if (secured) {
          await until(() => denied.size === relays.length, "all hosts reject automatic reconnect");
          assert(!revokedAt(b.engine, scope, editor.peerId));
          if (mode === "combined") {
            // A reopened authority can reconstruct the answer from its log. No relay access required.
            owned.release();
            await a.stop();
            a = await open(true);
            const wire = await retrieve(a.engine);
            const tampered = wire.slice();
            tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
            assert((await applyNotice(b.engine, target, tampered)).isErr());
            const business = (await a.engine.eventsSince(new Map()))
              .unwrap()
              .find(
                ({ event }) =>
                  event.peerId === issuer.peerId &&
                  event.changes.some((change) => change.table === "jobs"),
              );
            assert(business);
            assert(
              (await applyNotice(b.engine, target, signEvent(business.event, issuer).wire)).isErr(),
            );
            assert(
              (await applyNotice(b.engine, target, signEvent(unrelated, issuer).wire)).isErr(),
            );
            assert((await applyNotice(b.engine, target, signEvent(revoked, other).wire)).isErr());
            assert(
              (await applyNotice(b.engine, { ...target, partition: elsewhere }, wire)).isErr(),
            );
            assert((await applyNotice(b.engine, target, wire)).unwrap());
            const retry = noticeChallenge(a.engine, issuer, target).unwrap();
            const again = (
              await retry.answer(proveNotice(editor, target, retry.nonce).unwrap())
            ).unwrap();
            assert(
              again &&
                !(
                  await applyNotice(
                    b.engine,
                    target,
                    openNotice(editor, target, retry.nonce, again).unwrap(),
                  )
                ).unwrap(),
            );
            for (const [i, relay] of relays.entries())
              (await a.transports.add(transport(relay.url, "host" + i))).unwrap();
          }
        }
        if (mode !== "relay") {
          await until(() => !!revokedAt(b.engine, scope, editor.peerId), "revoked");
          await assert.rejects(
            async () => {
              // An update of a purged row touches nothing. An insert always reaches validation.
              await raw.db.insert(jobs).values({ id: "blocked", team: "red", status: "blocked" });
            },
            (error) =>
              error instanceof Error &&
              error.cause instanceof Error &&
              "_tag" in error.cause &&
              error.cause._tag === "GrantRevoked",
          );
        }
        assert(untouched.available());
        if (active && pending && stale) {
          late.resolve("old");
          await assert.rejects(pending);
          await assert.rejects(async () => {
            await stale;
          });
          assert.throws(() => active.live(() => query(active.db)));
          await assert.rejects(active.write((writer) => writer.delete(jobs)));
          assert.equal(b.transports.list().length, 0);
          for (const [i, v] of views.entries()) {
            assert.deepEqual(v.snapshot().data, []);
            assert.deepEqual(await v.ready, []);
            assert.equal(displayed.get(i), undefined);
          }
        } else if (mode === "relay") assert.equal((await direct())[0]?.status, "active");
        else {
          await until(() => views.every((view) => view.data()?.length === 0), "purged views");
          assert.deepEqual(await direct(), []);
        }
        const current = a.on(scope).unwrap();
        await current.db.update(jobs).set({ status: "after" }).where(eq(jobs.id, "x"));
        assert.equal((await current.db.select().from(jobs))[0]?.status, "after");
        await Bun.sleep(200);
        // Only a device that has received no withdrawal still holds its offline copy.
        const expected = mode === "relay" ? "active" : undefined;
        assert.equal((await direct())[0]?.status, expected);
        for (const view of views) view.release();
        if (mode !== "combined") owned.release();
        await b.stop();
        b = await open(false);
        assert.equal((await b.on(scope).unwrap().db.select().from(jobs))[0]?.status, expected);
        if (mode === "relay") return;
        b.grants.register(original).unwrap();
        assert.throws(() => session());
        b.grants.register(issue(false)).unwrap();
        const admitted = session();
        assert(admitted.available() && !active?.available());
        assert.equal((await query(admitted.db))[0]?.status, expected);
        assert.equal(
          (await applyNotice(b.engine, target, signEvent(revoked, issuer).wire)).unwrap(),
          false,
        );
        assert(admitted.available());
        if (mode === "combined") {
          const caught = admitted.live(() => query(admitted.db));
          await caught.ready;
          for (const [i, relay] of relays.entries())
            (await b.transports.add(transport(relay.url, "host" + i))).unwrap();
          await until(() => caught.data()?.[0]?.status === "after", "readmitted client catches up");
          const newer = (
            await revokeDevice(a.engine, { ...target, reason: "second removal" })
          ).unwrap();
          assert((await applyNotice(b.engine, target, signEvent(newer, issuer).wire)).unwrap());
          assert.equal(
            (await applyNotice(b.engine, target, signEvent(revoked, issuer).wire)).unwrap(),
            false,
          );
          assert.equal(
            revokedAt(b.engine, scope, editor.peerId)?.epochMilliseconds,
            revokedAt(a.engine, scope, editor.peerId)?.epochMilliseconds,
          );
          assert(!admitted.available());
        }
        b.grants.revoke(editor.peerId);
        assert(!admitted.available());
        await Bun.sleep(5);
        b.grants.register(issue(false, Temporal.Duration.from({ milliseconds: 200 }))).unwrap();
        const idle = session(true);
        // Readmission alone restores no data. Give the expiry check a live row to clear.
        await idle.write((writer) =>
          writer.insert(jobs).values({ id: "idle", team: "red", status: "new" }),
        );
        const live = idle.live(() => query(idle.db));
        assert.equal((await live.ready).length, 1);
        let expired = false;
        live.subscribe((rows) => {
          expired = rows.length === 0;
        });
        await until(() => expired, "idle expiry");
        assert(!idle.available());
      } finally {
        await b.stop();
        await a.stop();
        for (const relay of relays) await relay.stop();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20000,
  );

test("policy close holds off redial and recovers after compaction with a refreshed authority grant", async () => {
  const directory = mkdtempSync(join(tmpdir(), "notice-"));
  const trust = { issuer: issuer.peerId, authority: issuer.peerId };
  let elapsed = 0;
  const open = (owner: boolean) =>
    createMesh({
      now: () => Temporal.Now.instant().add({ seconds: owner ? 0 : elapsed }),
      identity: owner ? issuer : editor,
      schema: schema(),
      trust: { ...trust, ...(owner && { issuerKey: issuer }) },
      storage: { dialect: "sqlite", dir: join(directory, owner ? "authority" : "device") },
    });
  let a = (await open(true)).unwrap();
  const b = (await open(false)).unwrap();
  const issue = (id: typeof editor, validFor = ttl) =>
    a.grants
      .issue({
        device: id.peerId,
        account: "editor",
        role: "editor",
        partitions: [scope],
        validFor,
      })
      .unwrap();
  const relay = await startRelay(0, {
    dataDir: join(directory, "relay"),
    authorize: (_room, device) =>
      workspaceAccess({ ...trust, grants: a.grants, engine: a.engine }, scope, device) ?? "denied",
  });
  let endpoint = noticeEndpoint(a.engine, issuer, target);
  let responses = 0;
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const reply = await endpoint(req);
      if (req.method === "POST" && reply.ok && ++responses === 1)
        return new Response(null, { status: 503 });
      return reply;
    },
  });
  try {
    b.grants.register(issue(issuer, Temporal.Duration.from({ minutes: 1 }))).unwrap();
    b.grants.register(issue(editor)).unwrap();
    const reasons: string[] = [];
    const session = b
      .workspace({ partition: scope, account: "editor", onLock: (reason) => reasons.push(reason) })
      .unwrap();
    assert.equal((await fetch(http.url)).status, 403);
    (await revokeDevice(a.engine, { ...target, reason: "private reason" })).unwrap();
    assert(a.engine.notices);
    a.engine.acknowledge(other.peerId, a.engine.coverage().synced, Temporal.Now.instant());
    const compacted = (
      await a.engine.compact({ now: Temporal.Now.instant().add({ hours: 24 }) })
    ).unwrap();
    assert(compacted.removed > 0);
    await a.stop();
    a = (await open(true)).unwrap();
    endpoint = noticeEndpoint(a.engine, issuer, target);
    elapsed = 120;
    assert(!b.grants.get(issuer.peerId));
    assert(session.available());
    const done = Promise.withResolvers<boolean>();
    let dials = 0;
    const dial = webSocketDial(relay.url);
    const link = relayTransport({
      dial: () => {
        dials++;
        return dial();
      },
      reconnectMs: 5,
      recovery: {
        endpoint: http.url.href,
        target,
        lock: session.lock,
        refreshAuthority: async () => {
          b.grants.register(issue(issuer)).unwrap();
        },
        onRecovered: done.resolve,
        onError: done.reject,
      },
    });
    (await b.transports.add(link)).unwrap();
    assert(await done.promise);
    assert(!session.available());
    assert(revokedAt(b.engine, scope, editor.peerId));
    await Bun.sleep(50);
    assert.equal(dials, 1);
    assert.equal(responses, 2);
    assert.deepEqual(reasons, ["relay"]);
    await retryArchiveRead(a.engine, b.engine);
  } finally {
    await http.stop(true);
    await b.stop();
    await a.stop();
    await relay.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}, 10000);

test("an unsynchronized authority closes the socket temporarily and admits the next healthy dial", async () => {
  const dir = mkdtempSync(join(tmpdir(), "outage-"));
  let attempts = 0;
  const host = await startRelay(0, {
    dataDir: join(dir, "room"),
    authorize() {
      attempts++;
      if (attempts === 1) return;
      if (attempts === 2) throw new TypeError("Feed offline");
      return { current: () => true, subscribe: () => () => {} };
    },
  });
  let locked = false;
  const mesh = (
    await createMesh({
      schema: schema(),
      identity: editor,
      storage: { dialect: "sqlite", dir: join(dir, "device") },
      transports: [
        relayTransport({
          dial: webSocketDial(host.url),
          reconnectMs: 5,
          recovery: {
            endpoint: "https://unused.invalid/",
            target,
            lock() {
              locked = true;
            },
            onError() {
              locked = true;
            },
          },
        }),
      ],
    })
  ).unwrap();
  try {
    await until(() => attempts >= 3, "temporary refusal retries");
    await mesh.settled();
    assert.equal(attempts, 3);
    assert(!locked);
  } finally {
    await mesh.stop();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a challenge expires on the authority's injected clock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deadline-"));
  const mesh = (
    await createMesh({ schema: schema(), identity: issuer, storage: { dialect: "sqlite", dir } })
  ).unwrap();
  try {
    let now = Temporal.Now.instant();
    const challenge = noticeChallenge(mesh.engine, issuer, target, () => now).unwrap();
    now = challenge.expires;
    const proof = proveNotice(editor, target, challenge.nonce).unwrap();
    assert((await challenge.answer(proof)).isErr());
  } finally {
    await mesh.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Reuse the compacted authority and the device that has already accepted the notice.
// An unavailable archive should be retried, and the duplicate must not cause another fold.
async function retryArchiveRead(authority: Engine, device: Engine) {
  const archive = authority.notices;
  assert(archive);
  let reads = 0;
  let time = Temporal.Now.instant();
  const clock = () => time;
  const endpoint = noticeEndpoint(
    {
      ...authority,
      notices: {
        ...archive,
        read: async (partition, peer) => {
          if (++reads === 1) throw new TypeError("archive temporarily offline");
          return archive.read(partition, peer);
        },
      },
    },
    issuer,
    target,
    clock,
  );
  const responses: number[] = [];
  const captured: Headers[] = [];
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "GET") captured.push(new Headers(request.headers));
      const response = await endpoint(request);
      if (request.method === "POST") responses.push(response.status);
      return response;
    },
  });
  try {
    const recovered = await recoverNotice(
      { identity: editor, engine: device },
      {
        endpoint: http.url.href,
        target,
        lock() {},
        onError: () => assert.fail("Notice recovery failed"),
      },
    );
    assert.equal(recovered.unwrap(), false);
    assert.deepEqual(responses, [503, 200]);
    assert.equal(captured.length, 2);
    const [first, second] = captured;
    assert(first && second);
    assert.notEqual(first.get("Syncmesh-Request"), second.get("Syncmesh-Request"));
    for (const headers of captured) {
      const replay = () => new Request(http.url, { headers });
      assert.equal((await endpoint(replay())).status, 409);
      const restarted = noticeEndpoint(authority, issuer, target, clock);
      assert.equal((await restarted(replay())).status, 403);
    }
    time = time.add({ seconds: 30 });
    for (const headers of captured)
      assert.equal((await endpoint(new Request(http.url, { headers }))).status, 403);
    assert.equal(reads, 2);
  } finally {
    await http.stop(true);
  }
}

test("an authenticated LAN peer receives only its own cutoff after removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peer-revocation-"));
  const open = async (owner: boolean) =>
    (
      await createMesh({
        schema: schema(),
        identity: owner ? issuer : editor,
        trust: {
          issuer: issuer.peerId,
          authority: issuer.peerId,
          ...(owner && { issuerKey: issuer }),
        },
        storage: { dialect: "sqlite", dir: join(dir, owner ? "authority" : "device") },
      })
    ).unwrap();
  const a = await open(true),
    b = await open(false);
  try {
    for (const device of [issuer, editor, other])
      b.grants
        .register(
          a.grants
            .issue({
              account: "editor",
              role: "editor",
              device: device.peerId,
              partitions: [scope],
              validFor: ttl,
            })
            .unwrap(),
        )
        .unwrap();
    const air = virtualLan();
    for (const [mesh, local, remote] of [
      [a, "a", "b"],
      [b, "b", "a"],
    ] as const)
      (
        await mesh.transports.add(
          lan({
            id: "test",
            network: air.createNetwork(local, [remote]),
            name: "lan",
            announceEveryMs: 5,
          }),
        )
      ).unwrap();
    const db = a.on(scope).unwrap().db;
    const reader = b.on(scope).unwrap().db;
    const pump = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 150; i++) {
        await air.settle();
        if (await check()) return;
        await Bun.sleep(5);
      }
      assert.fail("peer did not catch up");
    };
    await db.insert(jobs).values({ id: "x", team: "red", status: "open" });
    await pump(async () => (await query(reader)).length === 1);
    const session = b.workspace({ partition: scope, account: "editor" }).unwrap();
    (await revokeDevice(a.engine, { ...target, reason: "removed" })).unwrap();
    await db.update(jobs).set({ status: "private" }).where(eq(jobs.id, "x"));
    (
      await revokeDevice(a.engine, { ...target, device: other.peerId, reason: "unrelated" })
    ).unwrap();
    await pump(async () => !!revokedAt(b.engine, scope, editor.peerId));
    await air.settle();
    assert(!session.available());
    assert.deepEqual(await query(reader), []);
    assert.equal(revokedAt(b.engine, scope, other.peerId), undefined);
  } finally {
    await b.stop();
    await a.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
