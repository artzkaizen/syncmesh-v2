import type { SqlDriver } from "./driver.js";

/** How far a counter jumps: more rows than any table took in the days a backup may be old. */
const FAR = 1_000_000;

/**
 * Moves every counter behind these tables' columns forward, after a database went back to a
 * backup: a row made from now on then takes no key that a row about to come back already has.
 *
 * @param relations The tables, each as a statement names it.
 */
export async function skipSequences(
  driver: SqlDriver,
  relations: readonly string[],
): Promise<void> {
  if (driver.dialect === "postgres") {
    const placeholders = relations.map((_, at) => `$${String(at + 1)}::regclass`).join(", ");
    if (relations.length === 0) return;
    const rows = await driver.all(
      `SELECT DISTINCT s.oid::regclass::text FROM pg_depend d
       JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
       WHERE d.deptype IN ('a', 'i') AND d.refobjid IN (${placeholders})`,
      [...relations],
    );
    for (const [name] of rows)
      await driver.all(
        `SELECT setval($1::regclass, (SELECT last_value FROM ${String(name)}) + ${String(FAR)})`,
        [String(name)],
      );
    return;
  }
  const counts = await driver.all(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
  );
  // only a table made with AUTOINCREMENT has a counter; any other takes the highest key plus one
  if (counts.length === 0) return;
  const names = new Set(relations.map((each) => each.replaceAll('"', "")));
  for (const [name] of await driver.all("SELECT name FROM sqlite_sequence"))
    if (names.has(String(name)))
      await driver.run(`UPDATE sqlite_sequence SET seq = seq + ${String(FAR)} WHERE name = ?`, [
        String(name),
      ]);
}
