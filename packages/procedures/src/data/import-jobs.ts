import type { StoreFailure } from "@syncmesh/engine";
import type { Result } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";

import { attempt } from "@syncmesh/storage";

/** How far each named import has come, beside the server's log: 0 once it has ended. */
export function openImportJobs(driver: SqlDriver) {
  const postgres = driver.dialect === "postgres";
  const table = postgres ? "syncmesh.imports" : "syncmesh_imports";
  const [first, second] = postgres ? ["$1", "$2"] : ["?1", "?2"];
  const ready = () =>
    driver.run(`CREATE TABLE IF NOT EXISTS ${table} (job TEXT PRIMARY KEY, at BIGINT NOT NULL)`);
  return {
    at: (job: string): Promise<Result<number, StoreFailure>> =>
      attempt("how far an import has come could not be read", async () => {
        await ready();
        const [row] = await driver.all(`SELECT at FROM ${table} WHERE job = ${first}`, [job]);
        return Number(row?.[0] ?? 0);
      }),
    keep: (job: string, at: number): Promise<Result<void, StoreFailure>> =>
      attempt("how far an import has come could not be kept", async () => {
        await ready();
        await driver.run(
          `INSERT INTO ${table} (job, at) VALUES (${first}, ${second})
           ON CONFLICT (job) DO UPDATE SET at = EXCLUDED.at`,
          [job, at],
        );
      }),
  };
}
