import { createAccessVersion, deviceIdentity } from "@syncmesh/client";
import { parsePartitionKey } from "@syncmesh/kernel";
import { createClient, sqlite } from "@syncmesh/procedures";
import { drizzleTable, partition, syncSchema, syncedTables } from "@syncmesh/schema";
import { wasmSqliteDriver } from "@syncmesh/sqlite-wasm";
import { schemaName } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { eq } from "drizzle-orm";

import { notes } from "./schema.js";

async function run() {
  const schema = syncSchema({
    tables: {
      notes: drizzleTable(notes, {
        partition: partition("workspace"),
        allow: ({ allow }) => ({ $default: allow }),
      }),
    },
  });
  const driver = (
    await wasmSqliteDriver({
      name: "protected",
      schema: schemaName(syncedTables(schema)),
      storage: "opfs-sahpool",
    })
  ).unwrap();
  const identity = (await deviceIdentity(driver)).unwrap();
  const client = createClient({
    schema,
    identity,
    trust: { issuer: identity.peerId, authority: identity.peerId, issuerKey: identity },
    storage: sqlite({ driver }),
  });
  const access = createAccessVersion(async () => "active", {
    maxAge: Temporal.Duration.from({ milliseconds: 250 }),
  });
  try {
    await client.$ready;
    const scope = parsePartitionKey("workspace:browser").unwrap();
    client.$grants
      .issue({
        device: identity.peerId,
        account: "browser",
        partitions: [scope],
        validFor: Temporal.Duration.from({ minutes: 1 }),
      })
      .unwrap();
    await access.refresh();
    const session = client
      .$workspace({
        partition: scope,
        account: "browser",
        access,
        selective: true,
      })
      .unwrap();
    await session.write((db) => db.insert(notes).values({ id: "local", body: "private" }));
    const view = session.live(() =>
      session.db.select().from(notes).where(eq(notes.id, "local")).orderBy(notes.id),
    );
    const before = (await view.ready).length;
    // Block the worker's event loop past the real deadline. No timeout callback can fire first.
    const resume = performance.now() + 270;
    while (performance.now() < resume) {
      /* deliberately suspended */
    }
    const after = view.snapshot().data.length;
    return { before, after, locked: !session.available(), storage: driver.storage };
  } finally {
    access.invalidate();
    await client.$close();
    await driver.close?.();
  }
}
void run().then(
  (result) => postMessage(result),
  (error) => postMessage(String(error)),
);
