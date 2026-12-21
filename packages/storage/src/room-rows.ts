import type { Cursors, StoreFailure } from "@syncmesh/engine";
import type { KeyedRecord, PartitionKey, RowKey, TableName } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { StoreFailure as Failure } from "@syncmesh/engine";
import {
  checkpointHash,
  encodeRecord,
  encodeSnapshotRows,
  issueCheckpoint,
  unpackRecord,
} from "@syncmesh/wire";

import type { SqlDriver } from "./driver.js";

import { stateTable } from "./namespace.js";
import { attempt, onConnection } from "./sql.js";

/**
 * One partition's rows as they stand, as a new device or one below the trim floor is sent them
 * (plan/api-redesign.md, 15.1 part 7): pages of the snapshot codec, the key holder's signed
 * statement over all of them, and the positions a device may adopt once it holds them.
 */
export interface StandingSet {
  readonly pages: readonly Uint8Array[];
  /** The key holder's signed statement, `[core, sig]`: the partition, the rows' hash, the positions. */
  readonly statement: Uint8Array;
  readonly coverage: Cursors;
}

export interface StandingDeps {
  readonly driver: SqlDriver;
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  /** How far each author's run goes for a reader of one room, read with the rows. */
  readonly runs: (room: string) => Cursors;
  /** A number that moves whenever a row of the room may have: the statement is kept until it does. */
  readonly stamp: (room: string) => number;
  /**
   * Tables left out of every set: the ones whose visibility the server decides row by row, which
   * are no partition's to sign for and are never handed on by a device.
   */
  readonly withheld?: ReadonlySet<string>;
  /** The most rows one page carries. Default 2,000. */
  readonly pageRows?: number;
}

const PAGE_ROWS = 2_000;

/**
 * Reads partitions' rows as they stand and signs for them. The statement is made once for each
 * state of a partition and reused: while no event of the room has been stored since, the same
 * rows hash to it again. The rows are read again each time, and never kept in memory.
 */
export function createStanding(deps: StandingDeps) {
  const { driver, holder, now } = deps;
  const rowsOf =
    driver.dialect === "postgres"
      ? `SELECT tbl, key, record FROM syncmesh.state_rows WHERE partition = $1 ORDER BY tbl, key`
      : `SELECT tbl, key, record FROM ${stateTable("state_rows")} WHERE partition = ? ORDER BY tbl, key`;
  /** Per room, the statement over its rows as they stood at one stamp. */
  const signed = new Map<string, { readonly stamp: number } & Omit<StandingSet, "pages">>();

  const read = async (room: string) => {
    const coverage = deps.runs(room);
    const stamp = deps.stamp(room);
    const found = await driver.all(rowsOf, [room]);
    const rows: KeyedRecord[] = [];
    for (const [table, key, record] of found) {
      if (deps.withheld?.has(String(table)) === true || !(record instanceof Uint8Array)) continue;
      const decoded = unpackRecord(record);
      if (decoded.isErr()) throw new Failure({ message: "a kept row does not decode" });
      // SAFETY: both columns were written from a TableName and a RowKey by the state store
      rows.push({
        table: String(table) as TableName,
        key: String(key) as RowKey,
        record: decoded.value,
      });
    }
    return { coverage, stamp, rows };
  };

  return {
    /**
     * The rows of one room's partition and the statement over them; `undefined` for a room that
     * holds none. Read in the connection's turn, with no transaction open: every event a
     * position counts is one whose rows the read sees.
     */
    read: (room: string): Promise<Result<StandingSet | undefined, StoreFailure>> =>
      attempt("the rows as they stand could not be read", () =>
        onConnection(driver, async () => {
          const { coverage, stamp, rows } = await read(room);
          if (rows.length === 0) return undefined;
          const size = deps.pageRows ?? PAGE_ROWS;
          const pages: Uint8Array[] = [];
          for (let at = 0; at < rows.length; at += size)
            pages.push(encodeSnapshotRows(rows.slice(at, at + size)));
          const kept = signed.get(room);
          if (kept !== undefined && kept.stamp === stamp)
            return { pages, statement: kept.statement, coverage: kept.coverage };
          const statement = issueCheckpoint(holder, {
            // SAFETY: a room's name is the key of the partition it serves
            partition: room as PartitionKey,
            stateHash: checkpointHash(
              rows.map(({ table, key, record }) => ({ table, key, record: encodeRecord(record) })),
            ),
            coverage: new Map(coverage),
            now: now(),
          });
          signed.set(room, { stamp, statement, coverage });
          return { pages, statement, coverage };
        }),
      ),
  };
}
