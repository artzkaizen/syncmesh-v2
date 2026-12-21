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

import type { SqlDriver, SqlRow } from "./driver.js";

import { stateTable } from "./namespace.js";
import { attempt, onConnection } from "./sql.js";

/**
 * One room's rows as they stand, as a new device or one below the trim floor is sent them
 * (plan/api-redesign.md, 15.1 part 7): pages of the snapshot codec, the key holder's signed
 * statement over all of them, and how far each author's run goes for these rows alone. A room
 * that keeps no row has a set too, of one empty page: a reader is told a room of its slice holds
 * nothing by a statement, never by silence.
 */
export interface StandingSet {
  /** The room the rows are in; `""` for rows in no partition. */
  readonly room: string;
  readonly pages: readonly Uint8Array[];
  /** The key holder's signed statement, `[core, sig]`: the partition, the rows' hash, the positions. */
  readonly statement: Uint8Array;
  /**
   * Per author who writes in this room, how far that author's whole run goes for a reader of
   * this room alone. A reader of several rooms may adopt, per author, the lowest any of its
   * rooms' sets names: a position stands only for rows that were carried.
   */
  readonly coverage: Cursors;
}

/** What a reader of several rooms is sent: every room's set, and the rows the gate decides. */
export interface StandingRows {
  readonly sets: readonly StandingSet[];
  /**
   * The rows of tables whose visibility the server decides row by row, in the rooms read: in no
   * statement, sent only as the server's gate admits each, and never handed on by a device.
   */
  readonly gated: readonly KeyedRecord[];
}

export interface StandingDeps {
  readonly driver: SqlDriver;
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  /** How far each author's run goes for a reader of one room alone, read with the rows. */
  readonly runs: (room: string) => Cursors;
  /** A number that moves whenever a row of the room may have: the statement is kept until it does. */
  readonly stamp: (room: string) => number;
  /**
   * Tables left out of every statement: the ones whose visibility the server decides row by row,
   * which are no partition's to sign for and are never handed on by a device.
   */
  readonly withheld?: ReadonlySet<string> | undefined;
  /**
   * Tables with a document column. Their rows as they stand do not carry the document, so a
   * reader whose rooms hold one is served no rows as they stand and claims no position by them.
   */
  readonly documented?: ReadonlySet<string> | undefined;
  /**
   * Whether a room's events are sealed to the server (a partition kind declared `sealed`). It
   * stores a device's write there whole and folds nothing of it, so its rows are not the record
   * of that room: a reader is served no rows as they stand for it, and its history is kept.
   */
  readonly sealed?: ((room: string) => boolean) | undefined;
  /** The most rows one page carries. Default 2,000. */
  readonly pageRows?: number;
}

const PAGE_ROWS = 2_000;

/** How often one room's rows are read again while events keep landing in it, before the read fails. */
const MOST_READS = 16;

/**
 * Reads rooms' rows as they stand and signs for them. The statement is made once for each state
 * of a room and reused: while no event of the room has been stored since, the same rows hash to
 * it again. The rows are read again each time, and never kept in memory.
 */
export function createStanding(deps: StandingDeps) {
  const { driver, holder, now } = deps;
  const rows = stateTable("state_rows");
  const [inRoom, inNone] =
    driver.dialect === "postgres"
      ? [
          `SELECT tbl, key, record FROM syncmesh.state_rows WHERE partition = $1 ORDER BY tbl, key`,
          `SELECT tbl, key, record FROM syncmesh.state_rows WHERE partition IS NULL ORDER BY tbl, key`,
        ]
      : [
          `SELECT tbl, key, record FROM ${rows} WHERE partition = ? ORDER BY tbl, key`,
          `SELECT tbl, key, record FROM ${rows} WHERE partition IS NULL ORDER BY tbl, key`,
        ];
  const ofTable =
    driver.dialect === "postgres"
      ? `SELECT 1 FROM syncmesh.state_rows WHERE tbl = $1 AND (partition = $2 OR partition IS NULL) LIMIT 1`
      : `SELECT 1 FROM ${rows} WHERE tbl = ? AND (partition = ? OR partition IS NULL) LIMIT 1`;
  /** Per room, the statement over its rows as they stood at one stamp. */
  const signed = new Map<
    string,
    { readonly stamp: number } & Pick<StandingSet, "statement" | "coverage">
  >();

  const decoded = ([table, key, record]: SqlRow): KeyedRecord | undefined => {
    if (!(record instanceof Uint8Array)) return undefined;
    const row = unpackRecord(record);
    if (row.isErr()) throw new Failure({ message: "a kept row does not decode" });
    // SAFETY: both columns were written from a TableName and a RowKey by the state store
    return { table: String(table) as TableName, key: String(key) as RowKey, record: row.value };
  };

  /**
   * One room's rows with the positions and the stamp they were read under. An event's rows are
   * in the database from its commit, and the room hears of the event a moment after, in the same
   * turn of the event loop: the rows are read again until a turn passes with the stamp unmoved,
   * so the positions and the statement are of the very rows sent, and never of the state before.
   */
  const settled = async (room: string) => {
    for (let tries = 0; ; tries += 1) {
      const coverage = deps.runs(room);
      const stamp = deps.stamp(room);
      const found = room === "" ? await driver.all(inNone) : await driver.all(inRoom, [room]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (deps.stamp(room) === stamp) return { coverage, stamp, found };
      if (tries >= MOST_READS)
        throw new Failure({ message: "the room's rows moved under every read of them" });
    }
  };

  /** One room's rows and its statement; the rows the gate decides beside them. */
  const read = async (room: string) => {
    const { coverage, stamp, found } = await settled(room);
    const held = found.flatMap((row) => decoded(row) ?? []);
    const gated = held.filter(({ table }) => deps.withheld?.has(table) === true);
    const own = held.filter(({ table }) => deps.withheld?.has(table) !== true);
    const documents = own.some(({ table }) => deps.documented?.has(table) === true);
    const size = deps.pageRows ?? PAGE_ROWS;
    const pages: Uint8Array[] = [];
    for (let at = 0; at < own.length || at === 0; at += size)
      pages.push(encodeSnapshotRows(own.slice(at, at + size)));
    const kept = signed.get(room);
    if (kept !== undefined && kept.stamp === stamp)
      return { set: { room, pages, ...kept }, gated, documents };
    const statement = issueCheckpoint(holder, {
      // SAFETY: a room's name is the key of the partition it serves
      ...(room !== "" && { partition: room as PartitionKey }),
      stateHash: checkpointHash(
        own.map(({ table, key, record }) => ({ table, key, record: encodeRecord(record) })),
      ),
      coverage: new Map(coverage),
      now: now(),
    });
    signed.set(room, { stamp, statement, coverage });
    return { set: { room, pages, statement, coverage }, gated, documents };
  };

  return {
    /**
     * Whether a reader of `room` reads a row with a document column, in the room or in no
     * partition: such a room keeps its whole history, because rows do not carry the document.
     */
    documents: (room: string): Promise<Result<boolean, StoreFailure>> =>
      attempt("the room's documents could not be read", () =>
        onConnection(driver, async () => {
          // a room sealed to the server keeps its history for the same reason: rows are not its record
          if (deps.sealed?.(room) === true) return true;
          for (const table of deps.documented ?? [])
            if ((await driver.all(ofTable, [table, room])).length > 0) return true;
          return false;
        }),
      ),
    /**
     * The rows of every room named and the statement over each; `undefined` when a room holds a
     * row with a document column, whose content rows as they stand do not carry. Read in the
     * connection's turn, with no transaction open: every event a position counts is one whose
     * rows the read sees.
     */
    read: (rooms: readonly string[]): Promise<Result<StandingRows | undefined, StoreFailure>> =>
      attempt("the rows as they stand could not be read", () =>
        onConnection(driver, async () => {
          const sets: StandingSet[] = [];
          const gated: KeyedRecord[] = [];
          if (rooms.some((room) => deps.sealed?.(room) === true)) return undefined;
          for (const room of rooms) {
            const found = await read(room);
            if (found.documents) return undefined;
            sets.push(found.set);
            gated.push(...found.gated);
          }
          return { sets, gated };
        }),
      ),
  };
}
