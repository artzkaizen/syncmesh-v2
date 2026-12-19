import type { RelayDial, RelayFrame } from "@syncmesh/relay";

import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { tableDigests } from "@syncmesh/engine";
import { seed } from "@syncmesh/kernel/test-fixtures";
import {
  decodeRelayFrame,
  isHello,
  joinFrame,
  relayTransport,
  secureLink,
  startRelay,
  webSocketDial,
} from "@syncmesh/relay";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { durableRelay } from "./hosts.js";

const notes = sqliteTable("notes", { id: text().primaryKey(), body: text().notNull() });
const org = partition("org", { roles: ladder("member") });
const schema = () =>
  syncSchema({
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), body: t.text() },
        partition: org,
        allow: ({ role }) => ({ $default: role("member") }),
      },
    },
  });

const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
type Dial = () => Promise<RelayDial> | RelayDial;

const until = async (check: () => Promise<boolean>, ms = 5000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return check();
};

/** One device on a room, ungranted: the schema is the only check, which is all a host test needs. */
const device = async (dial: Dial, n: number) =>
  (
    await createMesh({
      schema: schema(),
      identity: createIdentity(seed(n)).unwrap(),
      now: () => T0,
      transports: [relayTransport({ dial, reconnectMs: 20 })],
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();

/**
 * The scenario a phone runs against any host: two devices write into one room and each ends up
 * holding both writes. It answers with the state digests rather than the row counts, because
 * two peers can agree on how many rows they have and still disagree about what is in them.
 *
 * The writes are serialised — b only writes once it holds a's — so that the digests are the same
 * under every host. An HLC's logical counter moves when a remote event lands, so overlapping
 * writes stamp differently depending on which frame won a race, and comparing across hosts would
 * be comparing the timing rather than the room.
 */
const converge = async (dial: Dial) => {
  const a = await device(dial, 7);
  const b = await device(dial, 160);
  await Promise.all([a.ready(), b.ready()]);
  const ha = a.on("org:acme").unwrap();
  const hb = b.on("org:acme").unwrap();
  const count = (mesh: typeof ha) =>
    mesh.db
      .select()
      .from(notes)
      .then((r) => r.length);

  await ha.db.insert(notes).values({ id: "n1", body: "from a" });
  const arrived = await until(async () => (await count(hb)) === 1);
  await hb.db.insert(notes).values({ id: "n2", body: "from b" });
  const both =
    arrived && (await until(async () => (await count(ha)) === 2 && (await count(hb)) === 2));

  const digests = { a: tableDigests(a.engine.state()), b: tableDigests(b.engine.state()) };
  await a.stop();
  await b.stop();
  return { both, digests };
};

/** A raw client: answer the room's hello, join over the sealed link from empty cursors and keep what comes back — hellos and pages, undigested (D36). */
const probe = async (dial: Dial, n: number) => {
  const dialed = await dial();
  const identity = createIdentity(seed(n)).unwrap();
  const link = secureLink(identity);
  const frames: RelayFrame[] = [];
  dialed.onFrame((bytes) => {
    if (link.session() === undefined) {
      if (!isHello(bytes)) return;
      link.receive(bytes).unwrap();
      if (link.hello !== undefined) dialed.send(link.hello);
      const join = link.seal(joinFrame([3], identity.peerId, new Map()));
      if (join !== undefined) dialed.send(join);
      return;
    }
    const opened = link.receive(bytes);
    if (opened.isErr() || opened.value === undefined) return;
    const decoded = decodeRelayFrame(opened.value);
    if (decoded.isOk()) frames.push(decoded.value);
  });
  await until(() => Promise.resolve(frames.some((f) => f.kind === "hello")));
  dialed.close();
  const hello = frames.find((f) => f.kind === "hello");
  const events = frames.reduce((sum, f) => sum + (f.kind === "page" ? f.events.length : 0), 0);
  return { epoch: hello?.kind === "hello" ? hello.epoch : undefined, events };
};

describe("the same room under two hosts (D09, E25)", () => {
  test("a phone cannot tell an embedded relay from a Durable Object", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-do-host-"));
    const object = durableRelay(new Database(":memory:"), { keepaliveMs: 60_000, pageSize: 2 });
    const relay = await startRelay(0, { dataDir, keepaliveMs: 60_000, pageSize: 2 });
    try {
      const embedded = await converge(webSocketDial(relay.url));
      const durable = await converge(() => object.dial());
      expect(embedded.both).toBe(true);
      expect(durable.both).toBe(true);
      // the same events folded by the same engine: the digests must be equal across hosts, and
      // a host that reordered or dropped one would show up here and nowhere in the row counts
      expect(durable.digests.a).toEqual(embedded.digests.a);
      expect(durable.digests.b).toEqual(embedded.digests.b);
      expect(durable.digests.a).toEqual(durable.digests.b);
    } finally {
      await relay.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("an eviction rebuilds every socket, not only the one that woke the object", async () => {
    const object = durableRelay(new Database(":memory:"), { keepaliveMs: 60_000 });
    const a = await device(() => object.dial(), 7);
    const b = await device(() => object.dial(), 160);
    await Promise.all([a.ready(), b.ready()]);
    const ha = a.on("org:acme").unwrap();
    const hb = b.on("org:acme").unwrap();
    const count = (mesh: typeof ha) =>
      mesh.db
        .select()
        .from(notes)
        .then((r) => r.length);

    await ha.db.insert(notes).values({ id: "n1", body: "before" });
    expect(await until(async () => (await count(hb)) === 1)).toBe(true);

    object.evict(); // the room, its client table and its presence tier are gone; the sockets are not

    // only a's socket carries the frame that wakes the object; b never sends anything
    await ha.db.insert(notes).values({ id: "n2", body: "after" });
    expect(await until(async () => (await count(hb)) === 2)).toBe(true);
    expect(tableDigests(b.engine.state())).toEqual(tableDigests(a.engine.state()));
    await a.stop();
    await b.stop();
  }, 30_000);

  test("the epoch is the object's, not the instance's: an eviction does not restart the lineage", async () => {
    const object = durableRelay(new Database(":memory:"), { keepaliveMs: 60_000 });
    const a = await device(() => object.dial(), 7);
    await a.ready();
    await a.on("org:acme").unwrap().db.insert(notes).values({ id: "n1", body: "kept" });
    expect(await until(async () => (await probe(() => object.dial(), 40)).events === 1)).toBe(true);

    const before = await probe(() => object.dial(), 41);
    object.evict();
    const after = await probe(() => object.dial(), 42);
    expect(after.epoch).toBe(before.epoch ?? "?");
    expect(after.events).toBe(1); // and the log the epoch describes is still there
    await a.stop();
  }, 30_000);
});

describe("the gate before the pair", () => {
  test("a posture refuses a stranger's origin with 403 and admits the listed one, under the object's own name", async () => {
    const db = new Database(":memory:");
    const object = durableRelay(db, {
      name: "issues",
      posture: { allowedOrigins: ["https://app.example"], rooms: ["issues"], announce: false },
    });
    const dial = (origin: string, path = "/issues") =>
      object.gate(new Request(`https://relay.example${path}`, { headers: { origin } }));
    expect((await dial("https://evil.example"))?.status).toBe(403);
    expect(await dial("https://app.example")).toBeUndefined();
    // the platform routed this request to the object that *is* `issues`; the path is not consulted
    expect(await dial("https://app.example", "/somebody-elses-room")).toBeUndefined();
    db.close();
  });

  test("a hosted object states who reads it: no trust and no open is a definition error (D40)", () => {
    const db = new Database(":memory:");
    expect(() => durableRelay(db, { posture: { open: false } })).toThrow(
      "a room name is a bearer secret",
    );
    db.close();
  });

  test("with trust and announce left at its hosted default of off, the object still serves its own name", async () => {
    const db = new Database(":memory:");
    const issuer = createIdentity(seed(1)).unwrap();
    const object = durableRelay(db, {
      name: "acme",
      posture: { open: false, trust: { issuers: [issuer.peerId] } },
    });
    expect(await object.gate(new Request("https://relay.example/acme"))).toBeUndefined();
    db.close();
  });
});

describe("the room's socket cap (gap audit №5)", () => {
  test("a full object refuses the next upgrade with 503, and a close frees the seat", async () => {
    const db = new Database(":memory:");
    const object = durableRelay(db, { limits: { maxRoomConnections: 2 } });
    const request = () => object.gate(new Request("https://relay.example/main"));
    const first = object.dial();
    object.dial();
    expect((await request())?.status).toBe(503);
    first.close();
    expect(await request()).toBeUndefined();
    // the room opens behind the first socket; let it finish before its SQLite goes away
    await new Promise((resolve) => setTimeout(resolve, 20));
    db.close();
  });
});

describe("an object nobody is on can hibernate", () => {
  test("the last socket's close closes the room and stops its keepalive; the next socket opens it again", async () => {
    // the room's keepalive is the one interval with this period: count the ones left running
    const KEEPALIVE = 7_777;
    const running = new Set<unknown>();
    const { setInterval: realSet, clearInterval: realClear } = globalThis;
    // SAFETY: both forward every call to the real timers; only which keepalive timers live is read
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const timer = realSet(fn, ms);
      if (ms === KEEPALIVE) running.add(timer);
      return timer;
    }) as typeof globalThis.setInterval;
    // SAFETY: as above
    globalThis.clearInterval = ((timer?: Parameters<typeof realClear>[0]) => {
      running.delete(timer);
      realClear(timer);
    }) as typeof globalThis.clearInterval;
    try {
      const db = new Database(":memory:");
      const object = durableRelay(db, { keepaliveMs: KEEPALIVE });
      const first = object.dial();
      const second = object.dial();
      expect(await until(async () => running.size === 1)).toBe(true);
      first.close();
      // one socket is still on the room: it stays open
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(running.size).toBe(1);
      second.close();
      expect(await until(async () => running.size === 0)).toBe(true);
      // a socket after the object went quiet gets the room back, and the room speaks first
      const third = object.dial();
      let heard = 0;
      third.onFrame(() => void (heard += 1));
      expect(await until(async () => running.size === 1)).toBe(true);
      expect(await until(async () => heard > 0)).toBe(true);
      third.close();
      expect(await until(async () => running.size === 0)).toBe(true);
      db.close();
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    }
  });
});

test("a Durable Object reauthorizes the saved peer before replay on wake", async () => {
  const reasons: (string | undefined)[] = [];
  let withdrawn = "";
  const object = durableRelay(new Database(":memory:"), {
    authorize(_room, peer) {
      return peer === withdrawn ? "denied" : { current: () => true, subscribe: () => () => {} };
    },
  });
  const a = await device(() => {
    const dial = object.dial();
    dial.onClose((reason) => reasons.push(reason));
    return dial;
  }, 7);
  const b = await device(() => object.dial(), 160);
  const rows = (mesh: typeof a) =>
    mesh.on("org:acme").unwrap().db.select().from(notes).orderBy(notes.id);
  try {
    await Promise.all([a.ready(), b.ready()]);
    const writer = a.on("org:acme").unwrap().db;
    await writer.insert(notes).values({ id: "n1", body: "before" });
    expect(await until(async () => (await rows(b)).length === 1)).toBe(true);
    object.evict();
    withdrawn = a.engine.peerId;
    await writer.insert(notes).values({ id: "n2", body: "denied on wake" });
    expect(await until(async () => reasons.length > 0)).toBe(true);
    expect(reasons).toEqual(["Workspace access ended"]);
    await b.on("org:acme").unwrap().db.insert(notes).values({ id: "n3", body: "allowed" });
    const c = await device(() => object.dial(), 42);
    try {
      await c.ready();
      expect(await until(async () => (await rows(c)).some((row) => row.id === "n3"))).toBe(true);
      for (const mesh of [b, c])
        expect((await rows(mesh)).map((row) => row.id)).toEqual(["n1", "n3"]);
    } finally {
      await c.stop();
    }
  } finally {
    await a.stop();
    await b.stop();
  }
});
