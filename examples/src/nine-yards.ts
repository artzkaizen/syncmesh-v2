import { sqliteReplica } from "@syncmesh/drizzle";
import { parsePartitionKey } from "@syncmesh/kernel";
import { createClient, sqlite } from "@syncmesh/procedures";
import { drizzleTable, ladder, partition, syncSchema } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { pgSchema, text } from "drizzle-orm/pg-core";

// Nine Yards already has two PostgreSQL tables. Each call creates fresh Drizzle
// column builders. The two domains happen to store the same fields.
const fields = () => ({ id: text().primaryKey(), body: text().notNull() });
const tickets = pgSchema("support").table("messages", fields());
const conversations = pgSchema("chat").table("messages", fields());

// The app chooses exactly which tables to sync. An admin can also do an
// agent's work. One workspace is the replication boundary for this example.
const workspace = partition("workspace", { roles: ladder("admin", "agent") });
const schema = syncSchema({
  tables: {
    tickets: drizzleTable(tickets, {
      partition: workspace,
      allow: ({ role }) => ({ $default: role("agent") }),
    }),
    conversations: drizzleTable(conversations, {
      partition: workspace,
      allow: ({ role }) => ({ $default: role("admin") }),
    }),
  },
});

// Device queries use SQLite tables derived from the same manifest. A server
// would keep using the original tickets and conversations objects above.
const support = sqliteReplica(schema.support.messages);
const chat = sqliteReplica(schema.chat.messages);

// Simulate enrollment in one process. Production keeps the issuer key on the
// backend and the device key on the device. The backend gets the account,
// workspace and role from its authenticated membership record.
const member = { account: "alice", workspace: "nineyards", role: "admin" };
const scope = parsePartitionKey("workspace:" + member.workspace).unwrap();
const issuer = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
const device = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
const grant = issueGrant(issuer, {
  account: member.account,
  device: device.peerId,
  role: member.role,
  partitions: [scope],
  now: Temporal.Now.instant(),
  validFor: Temporal.Duration.from({ minutes: 5 }),
});

// The device pins the trusted issuer ID and receives the signed grant. With
// no transport configured both writes remain in this temporary local replica.
const driver = bunSqliteDriver(":memory:");
const client = createClient({
  schema,
  identity: device,
  trust: { issuer: issuer.peerId, authority: issuer.peerId },
  storage: sqlite({ driver }),
});
try {
  await client.$ready;
  client.$grants.register(grant).unwrap();
  const session = client.$workspace({ partition: scope, account: member.account }).unwrap();
  try {
    await session.write((db) => db.insert(support).values({ id: "1", body: "Track order" }));
    await session.write((db) => db.insert(chat).values({ id: "1", body: "Call courier" }));
    console.log("Support", (await session.db.select().from(support))[0]?.body);
    console.log("Chat", (await session.db.select().from(chat))[0]?.body);
  } finally {
    session.lock();
  }
} finally {
  await client.$close();
  await driver.close?.();
}
