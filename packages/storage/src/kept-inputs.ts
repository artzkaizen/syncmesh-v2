import type { PeerId, SeqNum } from "@syncmesh/kernel";

import type { SqlDriver, SqlRow } from "./driver.js";

import { logPlacement, logTable } from "./namespace.js";

/**
 * The input each write was made with, beside the ledger in the log's file: kept from the write's
 * own commit until the key holder accepts it, so a refused one can be made again
 * (plan/api-redesign.md, 5.7). Every statement runs bare on the connection it is given: the
 * callers' own transactions decide what it lands with.
 */
export function keptInputs(driver: Pick<SqlDriver, "dialect" | "log">) {
  const table = logTable("write_inputs", logPlacement(driver));
  const postgres = driver.dialect === "postgres";
  const bind = (n: number) => (postgres ? `$${n}` : `?${n}`);
  return {
    ddl: `CREATE TABLE IF NOT EXISTS ${table} (
      peer TEXT NOT NULL,
      seq ${postgres ? "BIGINT" : "INTEGER"} NOT NULL,
      input TEXT NOT NULL,
      PRIMARY KEY (peer, seq)
    )`,
    keep: async (
      on: Pick<SqlDriver, "run">,
      author: PeerId,
      seq: SeqNum,
      input: string,
    ): Promise<void> => {
      await on.run(
        `INSERT INTO ${table} (peer, seq, input) VALUES (${bind(1)}, ${bind(2)}, ${bind(3)})
          ON CONFLICT (peer, seq) DO NOTHING`,
        [author, seq, input],
      );
    },
    read: async (
      on: Pick<SqlDriver, "all">,
      author: PeerId,
      seq: SeqNum,
    ): Promise<string | undefined> => {
      const [row]: readonly SqlRow[] = await on.all(
        `SELECT input FROM ${table} WHERE peer = ${bind(1)} AND seq = ${bind(2)}`,
        [author, seq],
      );
      return row === undefined ? undefined : String(row[0]);
    },
    /** Forgets the inputs of one run of an author's writes. */
    drop: async (
      on: Pick<SqlDriver, "run">,
      author: PeerId,
      from: SeqNum,
      through: SeqNum = from,
    ): Promise<void> => {
      await on.run(
        `DELETE FROM ${table} WHERE peer = ${bind(1)} AND seq >= ${bind(2)} AND seq <= ${bind(3)}`,
        [author, from, through],
      );
    },
  };
}
