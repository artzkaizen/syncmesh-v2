import type { FileRef } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { turnTakingDriver } from "./sql.js";

/** One file a server keeps for one partition. */
export interface KeptFile {
  readonly partition: string;
  readonly ref: FileRef;
  /** Every byte arrived and hashed to the name. */
  readonly whole: boolean;
  /** The server's own code let other devices fetch it, where its column asks for that. */
  readonly approved: boolean;
  /** When the last live row stopped naming it; absent while one does. */
  readonly looseSince: number | undefined;
}

/** The files a server keeps, by partition and hash: what each is, and whose budget it is on. */
export interface KeptFiles {
  readonly get: (partition: string, hash: string) => Promise<KeptFile | undefined>;
  /** Every partition that keeps this file. */
  readonly homes: (hash: string) => Promise<readonly KeptFile[]>;
  readonly all: () => Promise<readonly KeptFile[]>;
  /** The bytes one organization keeps, everything within it included. */
  readonly spent: (organization: string) => Promise<number>;
  readonly begin: (
    partition: string,
    organization: string,
    ref: FileRef,
    at: number,
  ) => Promise<void>;
  readonly finish: (partition: string, hash: string) => Promise<void>;
  readonly approve: (hash: string) => Promise<void>;
  readonly loosen: (partition: string, hash: string, since: number | null) => Promise<void>;
  readonly forget: (partition: string, hash: string) => Promise<void>;
}

/** {@link KeptFiles} in the server's own database. */
export async function openKeptFiles(connection: SqlDriver): Promise<KeptFiles> {
  const { placeholder: p, name: dialect } = driverDialect(connection);
  const driver = turnTakingDriver(connection);
  const TABLE = logTable("kept_files", logPlacement(connection));
  const whole = connection.dialect === "postgres" ? "BIGINT" : "INTEGER";
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${TABLE} (partition TEXT NOT NULL, hash TEXT NOT NULL, organization TEXT NOT NULL, size ${whole} NOT NULL, type TEXT NOT NULL, name TEXT, whole ${whole} NOT NULL, approved ${whole} NOT NULL, loose_since ${whole}, PRIMARY KEY (partition, hash))`,
  ])
    await driver.run(sql);
  const COLUMNS = "partition, hash, size, type, name, whole, approved, loose_since";
  const read = async (where: string, params: readonly string[]): Promise<readonly KeptFile[]> => {
    const rows = await driver.all(`SELECT ${COLUMNS} FROM ${TABLE} ${where}`, params);
    return rows.map(([partition, hash, size, type, name, done, approved, loose]) => ({
      partition: String(partition),
      ref: {
        hash: String(hash),
        size: Number(size),
        type: String(type),
        ...(name !== null && name !== undefined && { name: String(name) }),
      },
      whole: Number(done) === 1,
      approved: Number(approved) === 1,
      looseSince: loose === null || loose === undefined ? undefined : Number(loose),
    }));
  };
  const ONE = `WHERE partition = ${p(1)} AND hash = ${p(2)}`;
  return {
    get: async (partition, hash) => (await read(ONE, [partition, hash]))[0],
    homes: (hash) => read(`WHERE hash = ${p(1)}`, [hash]),
    all: () => read("", []),
    spent: async (organization) => {
      const [row] = await driver.all(
        `SELECT COALESCE(SUM(size), 0) FROM ${TABLE} WHERE organization = ${p(1)}`,
        [organization],
      );
      return Number(row?.[0] ?? 0);
    },
    begin: (partition, organization, { hash, size, type, name }, at) =>
      // named by no row yet: the window it is kept for without one starts here
      driver.run(
        `INSERT INTO ${TABLE} (partition, hash, organization, size, type, name, whole, approved, loose_since) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, 0, 0, ${p(7)}) ON CONFLICT (partition, hash) DO NOTHING`,
        [partition, hash, organization, size, type, name ?? null, at],
      ),
    finish: (partition, hash) =>
      driver.run(`UPDATE ${TABLE} SET whole = 1 ${ONE}`, [partition, hash]),
    approve: (hash) => driver.run(`UPDATE ${TABLE} SET approved = 1 WHERE hash = ${p(1)}`, [hash]),
    loosen: (partition, hash, since) =>
      driver.run(
        `UPDATE ${TABLE} SET loose_since = ${p(1)} WHERE partition = ${p(2)} AND hash = ${p(3)}`,
        [since, partition, hash],
      ),
    forget: (partition, hash) => driver.run(`DELETE FROM ${TABLE} ${ONE}`, [partition, hash]),
  };
}
