import type { CaptureMarks } from "@syncmesh/cdc";

import { parseWatermark } from "@syncmesh/cdc";

import type { SqlDriver } from "./driver.js";

import { logPlacement, logTable, namespaceDdl } from "./namespace.js";

/**
 * Where change capture keeps its place on a server whose database is its only store
 * (plan/api-redesign.md, 15.1): one row per source in a table of the database's own, beside the
 * log and not in it. A place kept as an event is in no partition, and such an event is served to
 * every organization: each transaction another service committed would reach every device.
 *
 * @throws When the table cannot be made: there is nowhere to keep the place.
 */
export async function openCaptureMarks(driver: SqlDriver): Promise<CaptureMarks> {
  const table = logTable("capture_marks", logPlacement(driver));
  const postgres = driver.dialect === "postgres";
  for (const statement of namespaceDdl(postgres ? "postgres" : "sqlite"))
    await driver.run(statement);
  await driver.run(
    `CREATE TABLE IF NOT EXISTS ${table} (source TEXT PRIMARY KEY, watermark TEXT NOT NULL)`,
  );
  const [first, second] = postgres ? ["$1", "$2"] : ["?1", "?2"];
  return {
    read: async (source) => {
      const [row] = await driver.all(`SELECT watermark FROM ${table} WHERE source = ${first}`, [
        source,
      ]);
      const text = row?.[0];
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a cell off the driver is opaque until it is checked
      return typeof text === "string" ? parseWatermark(text).unwrapOr(null) : null;
    },
    write: async (source, at) => {
      await driver.run(
        `INSERT INTO ${table} (source, watermark) VALUES (${first}, ${second})
         ON CONFLICT (source) DO UPDATE SET watermark = excluded.watermark`,
        [source, at],
      );
    },
  };
}
