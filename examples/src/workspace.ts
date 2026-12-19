import { createAccessVersion } from "@syncmesh/client";
import { parsePartitionKey } from "@syncmesh/kernel";
import { createClient, sqlite } from "@syncmesh/procedures";
import { drizzleTable, ladder, partition, syncSchema } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant, verifyGrant } from "@syncmesh/wire";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

// A simulated login and two choices from the UI. Team is just a list filter.
const account = "alice";
const scope = parsePartitionKey("workspace:acme").unwrap();
const team = "dispatch";

// Drizzle defines the local columns. Syncmesh derives its schema from them
// and adds the workspace boundary and the role required for reads and writes.
const jobs = sqliteTable("jobs", {
  id: text().primaryKey(),
  team: text().notNull(),
  title: text().notNull(),
});
const schema = syncSchema({
  tables: {
    jobs: drizzleTable(jobs, {
      partition: partition("workspace", { roles: ladder("editor") }),
      allow: ({ role }) => ({ $default: role("editor") }),
    }),
  },
});

// This process plays both sides so the example needs no network. In an app,
// the device keeps its own key and sends only its public peer ID to the issuer.
const device = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();

// Backend only. One issuer owns this membership database and acts as authority.
// A production backend derives account from the authenticated request.
const issuer = createIdentity(crypto.getRandomValues(new Uint8Array(32))).unwrap();
using directory = new Database(":memory:");
directory.run(`CREATE TABLE memberships (
  account TEXT, scope TEXT, role TEXT NOT NULL, version INTEGER, active INTEGER,
  PRIMARY KEY (account, scope)
)`);
directory.run("INSERT INTO memberships VALUES (?, ?, 'editor', 1, 1)", [account, scope]);
const membership = directory.query<{ role: string; version: number }, [string, string]>(
  "SELECT role, version FROM memberships WHERE account = ? AND scope = ? AND active = 1",
);
async function loadAuthorizedVersion() {
  return membership.get(account, scope)?.version.toString();
}
function removeMembership() {
  directory.run(
    "UPDATE memberships SET active = 0, version = version + 1 WHERE account = ? AND scope = ?",
    [account, scope],
  );
}
const member = membership.get(account, scope);
if (!member) throw new Error("Cannot issue a grant");
const signedGrant = issueGrant(issuer, {
  account,
  device: device.peerId,
  partitions: [scope],
  role: member.role,
  now: Temporal.Now.instant(),
  validFor: Temporal.Duration.from({ hours: 1 }),
});

// Device. Pin the public ID from trusted configuration. Only the signed
// bytes cross from the issuer to the device during grant registration.
const client = createClient({
  schema,
  identity: device,
  trust: { issuer: issuer.peerId, authority: issuer.peerId },
  storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
});
// In production the device asks an authenticated backend endpoint for the
// version. Here we call the backend function directly. The 30-second limit
// is independent of the one-hour grant. Refresh before expiry to keep the view
// when membership is unchanged. Expiry, denial or a new version ends this view.
const access = createAccessVersion(loadAuthorizedVersion, {
  maxAge: Temporal.Duration.from({ seconds: 30 }),
});
try {
  await client.$ready;
  client.$grants.register(signedGrant).unwrap();
  if (!(await access.refresh())) throw new Error("Workspace unavailable");

  // This string stands in for the contents of the screen. The terminal prints
  // a trace of changes so we can see what was displayed before the lock.
  let screen = "";
  // A real screen stays mounted until navigation or logout. This script
  // advances to the next step as soon as the edited title reaches the screen.
  const update = Promise.withResolvers<"rendered" | "locked">();
  const session = client
    .$workspace({
      partition: scope,
      account,
      access,
      // Allow equality queries to skip work for changes to unrelated teams.
      selective: true,
      onLock(reason) {
        screen = "";
        update.resolve("locked");
        console.log("Locked (" + reason + "). Screen cleared.");
      },
      onError: (error) => console.error(error),
    })
    .unwrap();
  try {
    await session.write((db) =>
      db.insert(jobs).values([
        { id: "1", team: "dispatch", title: "Pack order" },
        { id: "2", team: "billing", title: "Send invoice" },
      ]),
    );
    // The live query must use this session's db so its access checks apply.
    const queue = session.live(() =>
      session.db.select().from(jobs).where(eq(jobs.team, team)).orderBy(jobs.id),
    );
    // Wait for the first read, then subscribe and paint the current snapshot
    // in the same turn. The script waits for a real update before removing Alice.
    let unsubscribe: (() => void) | undefined;
    try {
      await queue.ready;
      if (!session.available()) throw new Error("Workspace closed during startup");
      const render = (rows: readonly (typeof jobs.$inferSelect)[]) => {
        screen = rows.map((job) => job.title).join(", ");
        console.log(team, screen);
      };
      const nextTitle = "Ship order";
      unsubscribe = queue.subscribe((rows) => {
        // Lock sends one final empty list. Let onLock clear the screen.
        if (!session.available()) return;
        render(rows);
        if (screen === nextTitle) update.resolve("rendered");
      });
      const initial = queue.snapshot().data;
      if (initial.length !== 1 || initial[0]?.team !== team)
        throw new Error("Unexpected dispatch queue");
      render(initial);
      // A routine backend check returns the same version. The open queue survives.
      if (!(await access.refresh()) || !session.available()) throw new Error("Renewal failed");
      // Billing edits leave the dispatch screen unchanged.
      await session.write((db) =>
        db.update(jobs).set({ title: "Invoice sent" }).where(eq(jobs.id, "2")),
      );
      if (screen !== "Pack order") throw new Error("Wrong team on screen");
      await session.write((db) =>
        db.update(jobs).set({ title: nextTitle }).where(eq(jobs.id, "1")),
      );
      if ((await update.promise) === "locked")
        throw new Error("Workspace locked before the edit appeared");

      // The backend commits the membership change. A commit notification
      // would call invalidate on the device. Here we deliver it directly.
      // This locks the local session. The signed grant still verifies until
      // expiry. Enforce membership on the relay and use revokeDevices on the
      // authority for a signed device withdrawal.
      removeMembership();
      access.invalidate();
      if (session.available() || screen || queue.snapshot().data.length)
        throw new Error("Stale queue");
      if (await access.refresh()) throw new Error("Unexpected readmission");
      const held = client.$grants.wire(device.peerId);
      if (!held) throw new Error("Local lock unexpectedly removed the grant");
      verifyGrant(held, issuer.peerId, Temporal.Now.instant()).unwrap();
      console.log("Membership denied on refresh. Signed grant still verifies.");
    } finally {
      unsubscribe?.();
      queue.release();
    }
  } finally {
    session.lock();
  }
} finally {
  access.invalidate();
  await client.$close();
}
