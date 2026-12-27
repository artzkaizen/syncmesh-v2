import type { NoticeArchive } from "@syncmesh/engine";
import type { Identity } from "@syncmesh/wire";

import { signEvent } from "@syncmesh/wire";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable } from "./dialect.js";
import { attempt, onConnection } from "./sql.js";

/** Keeps the authority's latest signed withdrawal alongside the log, across compaction. */
export function sqlNoticeArchive(driver: SqlDriver, signer: Identity) {
  const table = logTable("withdrawals", logPlacement(driver));
  const { name, placeholder: p } = driverDialect(driver);
  const authority = signer.peerId;
  return attempt("Cannot open revocation archive", async (): Promise<NoticeArchive> => {
    await driver.run(`CREATE TABLE IF NOT EXISTS ${table} (
 authority TEXT NOT NULL, scope TEXT NOT NULL, device TEXT NOT NULL, wire ${name === "postgres" ? "BYTEA" : "BLOB"} NOT NULL,
 PRIMARY KEY(authority,scope,device))`);
    return {
      // Engine.mutate invokes record inside the log transaction. Never acquire a second turn here.
      async record(scope, device, event) {
        if (event.peerId !== authority) throw new TypeError("Unexpected notice signer");
        await driver.run(
          `INSERT INTO ${table} (authority,scope,device,wire)
     VALUES (${p(1)},${p(2)},${p(3)},${p(4)}) ON CONFLICT(authority,scope,device) DO UPDATE SET wire=excluded.wire`,
          [authority, scope, device, signEvent(event, signer).wire],
        );
      },
      read: (scope, device) =>
        onConnection(driver, async () => {
          const [row] = await driver.all(
            `SELECT wire FROM ${table} WHERE authority=${p(1)} AND scope=${p(2)} AND device=${p(3)}`,
            [authority, scope, device],
          );
          if (!row) return;
          if (!(row[0] instanceof Uint8Array)) throw new TypeError("Corrupt notice");
          return row[0];
        }),
    };
  });
}
