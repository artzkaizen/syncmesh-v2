import "./checkout.js";
import type { SqliteDriver, SqlRow } from "@syncmesh/storage";

import { createMesh } from "@syncmesh/client/internal";
import { sqliteReplica } from "@syncmesh/drizzle";
import { revokeDevice } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { postgresDriver } from "@syncmesh/postgres";
import {
  drizzleTable,
  ladder,
  partition,
  shippedSchema,
  syncSchema,
  syncedTables,
  t,
} from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import {
  installGuard,
  stagedChangeSource,
  schemaName,
  sqliteDriver,
  statePath,
} from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";
import { createIdentity } from "@syncmesh/wire";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { alias, pgSchema, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import postgres from "postgres";

const host = process.env.PGHOST;
assert(host?.startsWith("/tmp/syncmesh-pg."));
const inline = process.argv[2] === "inline";
assert.equal(process.env.PGDATABASE, inline ? "schemas_inline" : "schemas_attached");
const sql = postgres({ host, max: 1, onnotice: () => undefined });
const workspace = partition("workspace", { roles: ladder("admin", "agent") });
const scope = parsePartitionKey("workspace:nineyards").unwrap();
const columns = () => ({ id: text().primaryKey(), body: text().notNull() });
const support = pgSchema("support").table("messages", columns());
const chat = pgSchema("chat").table("messages", columns());
const schema = syncSchema({
  tables: {
    tickets: drizzleTable(support, {
      partition: workspace,
      allow: ({ role }) => ({ $default: role("agent") }),
    }),
    internalChat: drizzleTable(chat, {
      partition: workspace,
      allow: ({ role }) => ({ $default: role("admin") }),
    }),
  },
});
const fields = { id: t.text().primaryKey(), body: t.text() };
const native = syncSchema({
  schemas: {
    support: {
      messages: {
        columns: fields,
        partition: workspace,
        allow: ({ role }) => ({ $default: role("agent") }),
      },
    },
    chat: {
      messages: {
        columns: fields,
        partition: workspace,
        allow: ({ role }) => ({ $default: role("admin") }),
      },
    },
  },
});
assert.deepEqual(shippedSchema(native), shippedSchema(schema));
const tickets = sqliteReplica(native.support.messages);
const internalChat = sqliteReplica(schema.chat.messages);
const issuer = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
const device = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
const trust = { issuer: issuer.peerId, authority: issuer.peerId };
const authorityDriver = postgresDriver(sql);
const server = (
  await createMesh({
    schema,
    identity: issuer,
    trust: { ...trust, issuerKey: issuer },
    storage: { dialect: "postgres", driver: authorityDriver },
  })
).unwrap();
const file = host + "/" + process.env.PGDATABASE + ".db";
const fingerprint = schemaName(syncedTables(native));
function localDriver(): SqliteDriver {
  if (!inline) return bunSqliteDriver(file, fingerprint);
  const db = new Database(file, { create: true, strict: true });
  return {
    ...sqliteDriver({
      exec: (statement) => db.run(statement),
      run: (statement, values) => void db.run(statement, [...values]),
      // SAFETY: the Bun SQLite binding returns only SQLite scalar values.
      all: (statement, values) => db.query(statement).values(...values) as readonly SqlRow[],
      close: () => db.close(),
    }),
    log: "inline",
  };
}
const request = { partitions: [scope], validFor: Temporal.Duration.from({ hours: 1 }) };
const admin = server.grants
  .issue({ ...request, device: issuer.peerId, account: "alice", role: "admin" })
  .unwrap();
const agent = server.grants
  .issue({ ...request, device: device.peerId, account: "bob", role: "agent" })
  .unwrap();
async function open() {
  const driver = localDriver();
  const mesh = (
    await createMesh({
      schema: native,
      identity: device,
      trust,
      storage: { dialect: "sqlite", driver },
    })
  ).unwrap();
  mesh.grants.register(admin).unwrap();
  mesh.grants.register(agent).unwrap();
  assert.deepEqual(
    (
      await driver.all(
        "SELECT name FROM main.sqlite_master WHERE type='table' AND name LIKE '%__messages' ORDER BY name",
      )
    ).map((row) => row[0]),
    ["chat__messages", "support__messages"],
  );
  assert.equal(
    (await driver.all("PRAGMA database_list")).some((row) => row[1] === "syncmesh"),
    !inline,
  );
  return {
    ...mesh,
    stop: async () => {
      await mesh.stop();
      await driver.close?.();
    },
  };
}
let local = await open();
async function connect() {
  const air = virtualLan();
  for (const [mesh, here, there] of [
    [server, "server", "device"],
    [local, "device", "server"],
  ] as const)
    (
      await mesh.transports.add(
        lan({
          name: "peer",
          id: "schemas",
          network: air.createNetwork(here, [there]),
          announceEveryMs: 5,
        }),
      )
    ).unwrap();
  return async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      await air.settle();
      if (await check()) return;
      await Bun.sleep(5);
    }
    assert.fail("peer failed to converge");
  };
}
try {
  const remote = server.workspace({ partition: scope, account: "alice", selective: true }).unwrap();
  const current = local.workspace({ partition: scope, account: "bob", selective: true }).unwrap();
  const pgView = remote.live(() =>
    remote.db.select().from(support).where(eq(support.id, "1")).orderBy(support.id),
  );
  const queue = current.live(() =>
    current.db.select().from(tickets).where(eq(tickets.id, "1")).orderBy(tickets.id),
  );
  const privateView = remote.live(() =>
    remote.db.select().from(chat).where(eq(chat.id, "1")).orderBy(chat.id),
  );
  await Promise.all([pgView.ready, queue.ready, privateView.ready]);
  let pump = await connect();
  await remote.write((db) => db.insert(support).values({ id: "1", body: "ticket" }));
  await remote.write((db) => db.insert(chat).values({ id: "1", body: "private" }));
  await pump(
    () =>
      queue.snapshot().data[0]?.body === "ticket" &&
      privateView.snapshot().data[0]?.body === "private" &&
      local.engine.rowsIn(native.chat.messages.name, scope).size === 1,
  );
  assert.deepEqual(await current.db.select().from(internalChat), []);
  await assert.rejects(
    current.write((db) =>
      db.update(internalChat).set({ body: "forbidden" }).where(eq(internalChat.id, "1")),
    ),
  );
  await assert.rejects(async () => {
    await sql`DELETE FROM support.messages`;
  });
  await assert.rejects(async () => {
    await sql`DELETE FROM chat.messages`;
  });
  const conversation = alias(chat, "conversation");
  assert.deepEqual(
    await remote.db
      .select({ ticket: support.body, conversation: conversation.body })
      .from(support)
      .innerJoin(conversation, eq(support.id, conversation.id))
      .where(eq(support.id, "1")),
    [{ ticket: "ticket", conversation: "private" }],
  );
  const before = privateView.snapshot();
  await local.transports.remove("peer");
  await server.transports.remove("peer");
  await current.write((db) =>
    db.update(tickets).set({ body: "offline" }).where(eq(tickets.id, "1")),
  );
  assert.equal((await remote.db.select().from(support))[0]?.body, "ticket");
  pump = await connect();
  await pump(() => pgView.snapshot().data[0]?.body === "offline");
  assert.equal(privateView.snapshot(), before);
  const held = queue.snapshot();
  await remote.write((db) => db.delete(chat).where(eq(chat.id, "1")));
  await pump(
    () =>
      privateView.snapshot().data.length === 0 &&
      local.engine.rowsIn(native.chat.messages.name, scope).size === 0,
  );
  assert.equal(queue.snapshot(), held);
  queue.release();
  current.lock();
  await local.stop();
  await server.transports.remove("peer");
  if (!inline) rmSync(statePath(file, fingerprint));
  local = await open();
  const replayed = local.workspace({ partition: scope, account: "bob" }).unwrap();
  assert.deepEqual(await replayed.db.select().from(tickets), [{ id: "1", body: "offline" }]);
  assert.equal(local.engine.rowsIn(native.chat.messages.name, scope).size, 0);
  pump = await connect();
  await replayed.write((db) => db.delete(tickets).where(eq(tickets.id, "1")));
  await pump(() => pgView.snapshot().data.length === 0);
  (
    await revokeDevice(server.engine, {
      device: device.peerId,
      partition: scope,
      reason: "removed",
    })
  ).unwrap();
  await pump(() => !replayed.available());
  assert(remote.available());
  pgView.release();
  privateView.release();
  remote.lock();
  // Switch writer modes only after both sessions are done. The guard stores flat IDs,
  // then the sweeper presents the same relation names as the logical publication.
  const tables = syncedTables(schema);
  (
    await installGuard(authorityDriver, tables, {
      stage: [schema.support.messages.name, schema.chat.messages.name],
    })
  ).unwrap();
  await sql`INSERT INTO support.messages(id,body) VALUES ('1','first')`;
  await sql`INSERT INTO chat.messages(id,body) VALUES ('1','second')`;
  const source = stagedChangeSource({ name: "staged", driver: authorityDriver, tables });
  const stream = await source.start({ after: null });
  const seen = new Map();
  try {
    for await (const message of stream.changes) {
      if (message.t === "insert") seen.set(message.table, message.row.body);
      if (message.t === "commit") break;
    }
  } finally {
    stream.stop();
  }
  assert.deepEqual(Object.fromEntries(seen), {
    "support.messages": "first",
    "chat.messages": "second",
  });
  console.log("Postgres ↔ SQLite", inline ? "inline" : "attached", "passed");
} finally {
  await local.stop();
  await server.stop();
  await sql.end();
}
