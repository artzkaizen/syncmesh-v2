import type { RowWrite, WithheldKind, WriteKeys } from "@syncmesh/engine";
import type { PartitionKey, RowKey, TableName } from "@syncmesh/kernel";

import { packRecord, unpackRecord } from "@syncmesh/wire";

import type { SqlDriver, SqlRow } from "./driver.js";

import { driverDialect, logPlacement, logTable, namespaceDdl } from "./dialect.js";
import { sqlDocStore } from "./doc-store.js";
import { turnTakingDriver } from "./sql.js";

/** What an erasure or a restriction was asked about, as it was asked. */
export type ActAbout =
  | { readonly user: string }
  | { readonly partition: PartitionKey }
  | { readonly rows: { readonly table: string; readonly count: number } };

/**
 * One erasure or restriction as the server keeps it (plan/api-redesign.md, 15.5 and 15.14).
 * `hidden`: out of use, and still held. `done`: destroyed, or set aside. `ended`: taken back.
 */
export interface Act {
  readonly id: string;
  readonly kind: WithheldKind;
  readonly state: "hidden" | "done" | "ended";
  readonly about: ActAbout;
  readonly reason: string | undefined;
  /** Epoch milliseconds, each. */
  readonly madeAt: number;
  readonly takesEffect: number;
  /** When a restriction ends by itself, and how. */
  readonly until: number | undefined;
  readonly then: "lift" | "erase" | undefined;
  /** The rows it names, by partition and table. */
  readonly rows: readonly {
    readonly partition: PartitionKey | undefined;
    readonly keys: Readonly<Record<string, readonly string[]>>;
  }[];
  /** Columns of rows that stay: what they are emptied to, by partition, table and key. */
  readonly clears: readonly {
    readonly partition: PartitionKey | undefined;
    readonly table: string;
    readonly key: string;
    readonly columns: readonly string[];
  }[];
  readonly events: number;
  readonly files: number;
  /** The server's own last write that says this act: a device that has it has heard. */
  readonly said: number;
}

/** The acts a server keeps, and the rows a restriction set aside. */
export interface ActStore {
  readonly put: (act: Act) => Promise<void>;
  readonly get: (id: string) => Promise<Act | undefined>;
  readonly all: () => Promise<readonly Act[]>;
  readonly setAside: (act: string, rows: readonly RowWrite[]) => Promise<void>;
  readonly aside: (act: string) => Promise<readonly RowWrite[]>;
  /** Lets go of the rows an act set aside. */
  readonly drop: (act: string) => Promise<void>;
  /** Forgets an act and what it set aside. */
  readonly forget: (act: string) => Promise<void>;
}

/** {@link ActStore} in the server's own database. */
export async function openActs(connection: SqlDriver): Promise<ActStore> {
  const { placeholder: p, name: dialect } = driverDialect(connection);
  const ACTS = logTable("acts", logPlacement(connection));
  const ASIDE = logTable("held_rows", logPlacement(connection));
  const driver = turnTakingDriver(connection);
  const bytes = connection.dialect === "postgres" ? "BYTEA" : "BLOB";
  for (const sql of [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${ACTS} (id TEXT PRIMARY KEY, act TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${ASIDE} (act TEXT NOT NULL, tbl TEXT NOT NULL, key TEXT NOT NULL, record ${bytes} NOT NULL, PRIMARY KEY (act, tbl, key))`,
  ])
    await driver.run(sql);
  // SAFETY: the column holds what `put` wrote of an `Act`, which is plain data
  const read = ([text]: SqlRow): Act => JSON.parse(String(text)) as Act;
  return {
    put: (act) =>
      driver.run(
        `INSERT INTO ${ACTS} (id, act) VALUES (${p(1)}, ${p(2)}) ON CONFLICT (id) DO UPDATE SET act = excluded.act`,
        [act.id, JSON.stringify(act)],
      ),
    get: async (id) =>
      (await driver.all(`SELECT act FROM ${ACTS} WHERE id = ${p(1)}`, [id])).map(read)[0],
    all: async () => (await driver.all(`SELECT act FROM ${ACTS}`)).map(read),
    setAside: async (act, rows) => {
      for (const { table, key, record } of rows)
        await driver.run(
          `INSERT INTO ${ASIDE} (act, tbl, key, record) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}) ON CONFLICT (act, tbl, key) DO NOTHING`,
          [act, table, key, packRecord(record)],
        );
    },
    aside: async (act) =>
      (
        await driver.all(`SELECT tbl, key, record FROM ${ASIDE} WHERE act = ${p(1)}`, [act])
      ).flatMap(([table, key, record]) =>
        record instanceof Uint8Array
          ? [
              {
                // SAFETY: these columns were written from a TableName and a RowKey by `setAside`
                table: String(table) as TableName,
                // SAFETY: as above
                key: String(key) as RowKey,
                record: unpackRecord(record).unwrap(),
              },
            ]
          : [],
      ),
    drop: (act) => driver.run(`DELETE FROM ${ASIDE} WHERE act = ${p(1)}`, [act]),
    forget: async (act) => {
      await driver.run(`DELETE FROM ${ASIDE} WHERE act = ${p(1)}`, [act]);
      await driver.run(`DELETE FROM ${ACTS} WHERE id = ${p(1)}`, [act]);
    },
  };
}

/** Takes rows out of what a server keeps of them: the kept record, and the documents they hold. */
export async function forgetRows(connection: SqlDriver, keys: WriteKeys): Promise<void> {
  const { state } = driverDialect(connection);
  const driver = turnTakingDriver(connection);
  for (const [table, set] of keys)
    for (const key of set) await driver.run(state.deleteRow, [table, key]);
  const docs = (await sqlDocStore(connection)).unwrap();
  (await docs.forget(keys)).unwrap();
}
