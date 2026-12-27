import type { SqlDriver } from "./driver.js";

import { openActs } from "./acts.js";
import { logPlacement, logTable } from "./dialect.js";
import { inTransaction } from "./sql.js";

/**
 * What a copy of a database keeps of syncmesh's own: how its tables are set up, the files in it,
 * and what a restriction set aside. Everything else is about the mesh it was copied from.
 */
const KEPT: ReadonlySet<string> = new Set([
  "meta",
  "capture",
  "blobs",
  "blob_homes",
  "blob_ledger",
  "blob_rows",
  "blob_windows",
  "file_homes",
  "file_parts",
  "held_files",
  "kept_files",
  "acts",
  "held_rows",
]);

/** What names one log's lineage: a copy starts another. */
const LINEAGE = ["log-epoch", "log-arrival"] as const;

/** The mesh's own tables here, each as a statement names it, with the name it goes by. */
const ownTables = async (driver: SqlDriver): Promise<readonly (readonly [string, string])[]> => {
  const quoted = (name: string): string => `"${name}"`;
  if (driver.dialect === "postgres")
    return (await driver.all(`SELECT tablename FROM pg_tables WHERE schemaname = 'syncmesh'`)).map(
      ([name]) => [`syncmesh.${quoted(String(name))}`, String(name)] as const,
    );
  const derived = (
    await driver.all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'syncmesh!_%' ESCAPE '!'`,
    )
  ).map(([name]) => [quoted(String(name)), String(name).slice("syncmesh_".length)] as const);
  if (logPlacement(driver) === "inline") return derived;
  const log = await driver.all(`SELECT name FROM syncmesh.sqlite_master WHERE type = 'table'`);
  return [
    ...derived,
    ...log
      .map(([name]) => String(name))
      .filter((name) => !name.startsWith("sqlite_"))
      .map((name) => [`syncmesh.${quoted(name)}`, name] as const),
  ];
};

/** What was forgotten, for whoever asked to be told. */
export interface ClearedMesh {
  readonly events: number;
  readonly restrictions: number;
}

/**
 * Forgets the mesh a database's syncmesh tables are of: its events, devices, keys and access.
 * The app's own tables are not touched, nor the files, nor what a restriction set aside. An
 * erasure that could still be taken back can be no longer.
 *
 * The server must not be running on it. Its next start takes the app's rows in as a first one does.
 *
 * @param keep Written in place of what the server had kept beside its key.
 */
export async function clearMesh(
  driver: SqlDriver,
  keep: Readonly<Record<string, string>>,
): Promise<ClearedMesh> {
  const placement = logPlacement(driver);
  const [counted] = await driver.all(`SELECT count(*) FROM ${logTable("events", placement)}`);
  const store = await openActs(driver);
  let restrictions = 0;
  for (const act of await store.all()) {
    if (act.kind === "restricted" && act.state === "done") {
      restrictions += 1;
      // said to nobody in the mesh this becomes
      await store.put({ ...act, said: 0 });
      continue;
    }
    await store.forget(act.id);
  }
  const tables = await ownTables(driver);
  const param = driver.dialect === "postgres" ? ["$1", "$2"] : ["?", "?"];
  await inTransaction(driver, async () => {
    for (const [table, name] of tables)
      if (!KEPT.has(name)) await driver.run(`DELETE FROM ${table}`);
    const meta = logTable("meta", placement);
    await driver.run(
      `DELETE FROM ${meta} WHERE key IN (${LINEAGE.map((each) => `'${each}'`).join(", ")})`,
    );
    await driver.run(`DELETE FROM "_device"`);
    for (const pair of Object.entries(keep))
      await driver.run(`INSERT INTO "_device" ("key", "value") VALUES (${param.join(", ")})`, pair);
  });
  return { events: Number(counted?.[0] ?? 0), restrictions };
}
