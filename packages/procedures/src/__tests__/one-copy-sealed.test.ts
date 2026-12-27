import type { SqlDriver } from "@syncmesh/storage";

import { postgres, sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { parsePartitionKey, type Procedure, type RowKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { bunSqlDriver } from "@syncmesh/postgres";
import { createRelayHost, hostDial, relayTransport } from "@syncmesh/relay";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, createPartitionKeys, type Identity } from "@syncmesh/wire";
import { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { openOneCopy } from "../one-copy.js";

/**
 * A server whose database is its only store writes into a sealed partition
 * (plan/api-redesign.md, 15.1 part 1): the event is sealed and signed as it is written, with the
 * key the server's own access carries, so its rooms serve it as they serve any other.
 */
const SERVER = createIdentity(seed(90)).unwrap();
const INSIDE = createIdentity(seed(41)).unwrap();
const OUTSIDE = createIdentity(seed(42)).unwrap();
const LATE = createIdentity(seed(43)).unwrap();
const W1 = parsePartitionKey("workspace:w1").unwrap();
const W2 = parsePartitionKey("workspace:w2").unwrap();
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text() },
      partition: partition("workspace", { sealed: true }),
      allow: ({ allow }) => ({ $default: allow }),
    },
  },
});
const { name: table, columnNames } = schema.tables.notes;
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixture names; naming rules are not under test */
const CREATE = "notes.create" as Procedure;
const key = (id: string) => id as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
const HOUR = Temporal.Duration.from({ hours: 1 });
const trust = { issuer: SERVER.peerId, authority: SERVER.peerId };
const PG_URL = Bun.env["SYNCMESH_PG_URL"] ?? "";

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await Bun.sleep(5);
  return check();
};

/** A Postgres database of the test's own, dropped when the test is done with it. */
const ownDatabase = async () => {
  const name = `sealed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new SQL(PG_URL);
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const at = new URL(PG_URL);
  at.pathname = `/${name}`;
  const sql = new SQL(at.toString());
  return {
    driver: bunSqlDriver(sql),
    drop: async () => {
      await sql.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    },
  };
};

/** A one-copy server that issues access, over `driver`, with one room per workspace. */
const startServer = async (
  driver: SqlDriver,
  drop: () => Promise<void> = async () => {},
  /** Whether the server holds the partitions' content keys: without them its access carries none. */
  keyed = true,
  /** Whether the rooms seat only devices the server granted, which is what lets them serve rows as they stand. */
  gated = false,
) => {
  const storage =
    driver.dialect === "postgres"
      ? // SAFETY: the dialect was just read off the driver
        postgres({ driver: driver as SqlDriver & { readonly dialect: "postgres" }, oneCopy: true })
      : sqlite({ driver, oneCopy: true });
  const mesh = (
    await createMesh({
      schema,
      identity: SERVER,
      storage,
      trust: {
        ...trust,
        issuerKey: SERVER,
        ...(keyed && { partitionKeys: createPartitionKeys({ sealed: () => true }) }),
      },
    })
  ).unwrap();
  const oneCopy = await openOneCopy({
    driver,
    engine: mesh.engine,
    log: mesh.engine.log,
    identity: SERVER,
    grants: mesh.grants,
    now: () => Temporal.Now.instant(),
    sealedKinds: schema.sealedKinds,
  });
  const host = createRelayHost({
    openRoomStore: (name) => oneCopy.openRoomStore(name),
    // sealed events travel on the relay version that carries them
    versions: [6],
    ...(gated && { posture: { trust: { issuers: [SERVER.peerId] } } }),
  });
  const room = String(W1);
  (
    await mesh.transports.add(
      relayTransport({
        dial: hostDial(host, room),
        name: `custody:${room}`,
        holds: { cursors: () => oneCopy.runs(room) },
      }),
    )
  ).unwrap();
  /** Access for one device, as the wire a device registers. */
  const access = (device: Identity, partitions = [W1]) =>
    mesh.grants.issue({ device: device.peerId, account: "a", partitions, validFor: HOUR }).unwrap();
  const write = (id: string, body: string) =>
    mesh.engine.mutate(
      CREATE,
      (tx) =>
        tx.insert(
          table,
          key(id),
          new Map([
            [columnNames.id, id],
            [columnNames.body, body],
          ]),
        ),
      { partition: W1 },
    );
  const stop = async () => {
    await mesh.stop();
    await host.close();
    oneCopy.close();
    await driver.close?.();
    await drop();
  };
  return { mesh, host, access, write, stop, driver };
};
type Server = Awaited<ReturnType<typeof startServer>>;

/** A device on the room of `W1`, holding the access `wires` carry. */
const join = async (server: Server, identity: Identity, wires: readonly Uint8Array[]) => {
  const mesh = (
    await createMesh({
      schema,
      identity,
      trust,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();
  for (const wire of wires) mesh.grants.register(wire).unwrap();
  (await mesh.transports.add(relayTransport({ dial: hostDial(server.host, String(W1)) }))).unwrap();
  const bodies = async () =>
    ((await mesh.query?.("SELECT body FROM notes ORDER BY id")) ?? []).map((row) => row[0]);
  return { mesh, bodies };
};

const stored = async (driver: SqlDriver) =>
  Number((await driver.all("SELECT COUNT(*) FROM syncmesh.events"))[0]?.[0]);

/** The whole of it on one database: a reader inside, one outside, and one that joins afterwards. */
const sealedWrite = async (server: Server) => {
  const own = server.access(SERVER);
  const inside = await join(server, INSIDE, [own, server.access(INSIDE)]);
  const outside = await join(server, OUTSIDE, [own, server.access(OUTSIDE, [W2])]);
  try {
    const first = await server.write("n1", "from the server");
    expect(first.isOk()).toBe(true);
    // a socket that was here when the server wrote is sent the write, and reads it
    expect(await until(async () => (await inside.bodies()).length === 1)).toBe(true);
    expect(await inside.bodies()).toEqual(["from the server"]);
    // and the next one too: its position did not pass the first
    (await server.write("n2", "and again")).unwrap();
    expect(await until(async () => (await inside.bodies()).length === 2)).toBe(true);
    // a device outside the partition holds no key: whatever reaches it, it reads nothing
    await Bun.sleep(50);
    expect(await outside.bodies()).toEqual([]);
    // the log holds what it serves: every entry sealed, with the server's signature beside it
    const rows = await server.driver.all("SELECT sig FROM syncmesh.events");
    expect(rows).toHaveLength(2);
    for (const [sig] of rows) expect(sig).toBeInstanceOf(Uint8Array);
    // a device that joins afterwards is caught up on both
    const late = await join(server, LATE, [own, server.access(LATE)]);
    try {
      expect(await until(async () => (await late.bodies()).length === 2)).toBe(true);
      expect(await late.bodies()).toEqual(["from the server", "and again"]);
    } finally {
      await late.mesh.stop();
    }
  } finally {
    await inside.mesh.stop();
    await outside.mesh.stop();
  }
};

describe("a one-copy server's own write in a sealed partition", () => {
  test("is sealed and signed as it is written, and read by a device in the partition (SQLite)", async () => {
    const server = await startServer(bunSqliteDriver(":memory:"));
    try {
      await sealedWrite(server);
    } finally {
      await server.stop();
    }
  });

  test.skipIf(PG_URL === "")(
    "is sealed and signed as it is written, and read by a device in the partition (Postgres)",
    async () => {
      const { driver, drop } = await ownDatabase();
      const server = await startServer(driver, drop);
      try {
        await sealedWrite(server);
      } finally {
        await server.stop();
      }
    },
  );

  test("fails as a value, and stores nothing, while the server's access carries no key for the partition", async () => {
    const server = await startServer(bunSqliteDriver(":memory:"), undefined, false);
    try {
      // access that names the partition and wraps no key: the rules pass, and nothing can seal
      server.access(SERVER);
      const refused = await server.write("n1", "no key");
      expect(refused.isErr()).toBe(true);
      if (refused.isErr()) {
        expect(refused.error._tag).toBe("PartitionNotGranted");
        expect(refused.error.message).toContain("sealed");
      }
      expect(await stored(server.driver)).toBe(0);
      expect(await server.driver.all("SELECT 1 FROM notes")).toEqual([]);
      // the write after a refused one is numbered as if the refused one never was
      const again = await server.write("n1", "still no key");
      expect(again.isErr()).toBe(true);
      expect(await stored(server.driver)).toBe(0);
    } finally {
      await server.stop();
    }
  });

  /**
   * A device's write in a sealed partition is stored by the server whole and folded into nothing:
   * its rows are not the record of that room. A room that seats only granted devices serves rows
   * as they stand, and for a sealed room they would be a statement over rows the device's write
   * is not in, with positions past it: the write would never reach a device that joins later.
   */
  test("a device's sealed write reaches a device that joins a granted room later", async () => {
    const server = await startServer(bunSqliteDriver(":memory:"), undefined, true, true);
    const own = server.access(SERVER);
    const inside = await join(server, INSIDE, [own, server.access(INSIDE)]);
    try {
      (await server.write("n1", "from the server")).unwrap();
      const written = await inside.mesh.engine.mutate(
        CREATE,
        (tx) =>
          tx.insert(
            table,
            key("d1"),
            new Map([
              [columnNames.id, "d1"],
              [columnNames.body, "from a device"],
            ]),
          ),
        { partition: W1 },
      );
      expect(written.isOk()).toBe(true);
      expect(await until(async () => (await stored(server.driver)) === 2)).toBe(true);
      // the server holds the device's write and reads none of it
      expect(await server.driver.all("SELECT id FROM notes ORDER BY id")).toEqual([["n1"]]);
      const late = await join(server, LATE, [own, server.access(LATE)]);
      try {
        expect(await until(async () => (await late.bodies()).length === 2)).toBe(true);
        expect(await late.bodies()).toEqual(["from a device", "from the server"]);
      } finally {
        await late.mesh.stop();
      }
    } finally {
      await inside.mesh.stop();
      await server.stop();
    }
  });

  test("an unsealed partition's write is signed as before", async () => {
    const open = syncSchema({
      tables: {
        notes: {
          columns: { id: t.text().primaryKey(), body: t.text() },
          partition: partition("workspace"),
          allow: ({ allow }) => ({ $default: allow }),
        },
      },
    });
    const driver = bunSqliteDriver(":memory:");
    const mesh = (
      await createMesh({
        schema: open,
        identity: SERVER,
        storage: sqlite({ driver, oneCopy: true }),
      })
    ).unwrap();
    try {
      (
        await mesh.engine.mutate(
          CREATE,
          (tx) =>
            tx.insert(
              table,
              key("n1"),
              new Map([
                [columnNames.id, "n1"],
                [columnNames.body, "open"],
              ]),
            ),
          { partition: W1 },
        )
      ).unwrap();
      const [sig] = (await driver.all("SELECT sig FROM syncmesh.events"))[0] ?? [];
      expect(sig).toBeInstanceOf(Uint8Array);
    } finally {
      await mesh.stop();
    }
  });
});
