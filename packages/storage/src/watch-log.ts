import type { StoreFailure, StoredEvent } from "@syncmesh/engine";

import { Result } from "@syncmesh/result";

import type { SqlDriver } from "./driver.js";

import { decodeStoredEvent } from "./event-store.js";
import { logPlacement, logTable, namespaceDdl } from "./namespace.js";
import { serverLogSql } from "./server-log-sql.js";
import { attempt, inTransaction, onConnection } from "./sql.js";

/** One stored event and its place in the order the server took events in. */
export interface ArrivedEvent {
  readonly entry: StoredEvent;
  readonly arrival: number;
}

/** A server's log read in arrival order, and how far each watched table has been read. */
export interface WatchLog {
  /**
   * How far the watchers of a table have come. A table nobody has watched before starts at the
   * log's end: what was taken in before is not replayed to them.
   */
  readonly place: (table: string) => Promise<Result<number, StoreFailure>>;
  /** Keeps how far a table's watchers have come, so a restart goes on from there. */
  readonly keep: (table: string, arrival: number) => Promise<Result<void, StoreFailure>>;
  /** The events that arrived after a place, in order, at most `limit` of them. */
  readonly after: (
    arrival: number,
    limit: number,
  ) => Promise<Result<readonly ArrivedEvent[], StoreFailure>>;
}

/**
 * Opens the places of a server's watchers beside its log (plan/api-redesign.md, D-16). The log
 * must be in the one-copy layout: its events carry the order they arrived in.
 */
export async function openWatchLog(driver: SqlDriver): Promise<Result<WatchLog, StoreFailure>> {
  const placement = logPlacement(driver);
  const postgres = driver.dialect === "postgres";
  const places = logTable("watches", placement);
  const events = logTable("events", placement);
  const [first, second] = postgres ? ["$1", "$2"] : ["?1", "?2"];
  // never lower than it was, whatever a trim removed since
  const end = `(${serverLogSql(driver).lastArrival})`;
  const made = await attempt("the places of `server.watch` could not be made", () =>
    inTransaction(driver, async () => {
      for (const statement of namespaceDdl(postgres ? "postgres" : "sqlite"))
        await driver.run(statement);
      await driver.run(
        `CREATE TABLE IF NOT EXISTS ${places} (tbl TEXT PRIMARY KEY, arrival BIGINT NOT NULL)`,
      );
    }),
  );
  return made.map(() => ({
    place: (table) =>
      attempt("a watcher's place could not be read", () =>
        inTransaction(driver, async () => {
          await driver.run(
            `INSERT INTO ${places} (tbl, arrival) VALUES (${first}, COALESCE(${end}, 0))
             ON CONFLICT (tbl) DO NOTHING`,
            [table],
          );
          const [row] = await driver.all(`SELECT arrival FROM ${places} WHERE tbl = ${first}`, [
            table,
          ]);
          return Number(row?.[0] ?? 0);
        }),
      ),
    keep: (table, arrival) =>
      attempt("a watcher's place could not be kept", () =>
        inTransaction(driver, async () => {
          await driver.run(`UPDATE ${places} SET arrival = ${second} WHERE tbl = ${first}`, [
            table,
            arrival,
          ]);
        }),
      ),
    after: async (arrival, limit) => {
      const rows = await attempt("the log could not be read for `server.watch`", () =>
        onConnection(driver, () =>
          driver.all(
            `SELECT core, local, sig, arrival FROM ${events}
             WHERE arrival > ${first} AND local = 0 ORDER BY arrival LIMIT ${second}`,
            [arrival, limit],
          ),
        ),
      );
      return rows.andThen((read) =>
        Result.all(
          read.map((row) =>
            decodeStoredEvent(row).map((entry) => ({ entry, arrival: Number(row[3]) })),
          ),
        ),
      );
    },
  }));
}
