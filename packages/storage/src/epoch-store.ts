import type { PeerId } from "@syncmesh/kernel";
import type { EpochStore } from "@syncmesh/wire";

import { StoreFailure } from "@syncmesh/engine";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { attempt, onConnection } from "./sql.js";

/** Only encrypted histories belong here. Epoch zero means an explicit first provision. */
export function sqlEpochStore(driver: SqlDriver, issuer: PeerId) {
  return attempt("Could not open epoch history", async (): Promise<EpochStore> => {
    const { name, placeholder: p } = driverDialect(driver);
    const table = logTable("key_epochs", logPlacement(driver));
    const binary = name === "postgres" ? "BYTEA" : "BLOB";
    for (const sql of namespaceDdl(name)) await driver.run(sql);
    await driver.run(`CREATE TABLE IF NOT EXISTS ${table} (
    issuer TEXT NOT NULL, scope TEXT NOT NULL, epoch INTEGER NOT NULL, sealed ${binary} NOT NULL,
    PRIMARY KEY (issuer, scope))`);
    const where = `issuer = ${p(1)} AND scope = ${p(2)}`;
    return {
      read: (partition) =>
        onConnection(driver, async () => {
          const [row] = await driver.all(`SELECT epoch, sealed FROM ${table} WHERE ${where}`, [
            issuer,
            partition,
          ]);
          if (!row) return;
          const sealed = row[1];
          if (!(sealed instanceof Uint8Array))
            throw new StoreFailure({ message: "Unreadable key history" });
          return { epoch: Number(row[0]), sealed };
        }),
      commit: (partition, expected, sealed) =>
        onConnection(driver, async () => {
          const rows =
            expected === 0
              ? await driver.all(
                  `INSERT INTO ${table} (issuer,scope,epoch,sealed) VALUES (${p(1)},${p(2)},1,${p(3)}) ON CONFLICT DO NOTHING RETURNING epoch`,
                  [issuer, partition, sealed],
                )
              : await driver.all(
                  `UPDATE ${table} SET epoch=epoch+1, sealed=${p(1)} WHERE issuer=${p(2)} AND scope=${p(3)} AND epoch=${p(4)} RETURNING epoch`,
                  [sealed, issuer, partition, expected],
                );
          if (rows.length !== 1)
            throw new StoreFailure({
              message: "Concurrent key rotation. Reload the current epoch",
            });
        }),
    };
  });
}
