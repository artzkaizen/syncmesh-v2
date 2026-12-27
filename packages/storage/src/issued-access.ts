import type { PeerId } from "@syncmesh/kernel";

import { bytesToHex, sha256, splitGrant } from "@syncmesh/wire";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { attempt, turnTakingDriver } from "./sql.js";

/**
 * Every record of access a server signed, by its hash: what tells one it signed from one signed
 * with its key by somebody who stole it.
 */
export interface IssuedAccess {
  /** Notes each record of a grant the server has just signed. */
  readonly note: (wire: Uint8Array) => Promise<void>;
  readonly has: (core: Uint8Array) => Promise<boolean>;
}

/** {@link IssuedAccess} in the server's own database. */
export async function openIssuedAccess(connection: SqlDriver): Promise<IssuedAccess> {
  const { placeholder: p, name: dialect } = driverDialect(connection);
  const TABLE = logTable("issued_access", logPlacement(connection));
  const driver = turnTakingDriver(connection);
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${TABLE} (hash TEXT PRIMARY KEY)`,
  ])
    await driver.run(sql);
  const hash = (core: Uint8Array): string => bytesToHex(sha256(core));
  return {
    note: async (wire) => {
      for (const { core } of splitGrant(wire).unwrapOr([]))
        await driver.run(
          `INSERT INTO ${TABLE} (hash) VALUES (${p(1)}) ON CONFLICT (hash) DO NOTHING`,
          [hash(core)],
        );
    },
    has: async (core) =>
      (await driver.all(`SELECT 1 FROM ${TABLE} WHERE hash = ${p(1)}`, [hash(core)])).length > 0,
  };
}

/** The number of the last write one author has in a log; nothing where it has none. */
export async function lastWrite(
  connection: SqlDriver,
  author: PeerId,
): Promise<number | undefined> {
  const { placeholder: p } = driverDialect(connection);
  const TABLE = logTable("events", logPlacement(connection));
  const driver = turnTakingDriver(connection);
  // a database nothing has written to yet has no log
  const read = await attempt("the log could not be read", () =>
    driver.all(`SELECT MAX(seq) FROM ${TABLE} WHERE peer = ${p(1)}`, [author]),
  );
  const found = read.unwrapOr([])[0]?.[0];
  return found === null || found === undefined ? undefined : Number(found);
}
