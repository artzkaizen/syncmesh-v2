import type { Cursors, StoreFailure } from "@syncmesh/engine";
import type {
  KeyedRecord,
  PartitionKey,
  PeerId,
  RowKey,
  SeqNum,
  TableName,
} from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { StoreFailure as Failure } from "@syncmesh/engine";
import { checkpointHash, encodeRecord, issueCheckpoint, unpackRecord } from "@syncmesh/wire";

import type { SqlDriver, SqlRow } from "./driver.js";
import type { StandingDocs } from "./room-docs.js";

import { stateTable } from "./namespace.js";
import { createRoomDocs, lowered, standingPages } from "./room-docs.js";
import { attempt, onConnection } from "./sql.js";

/**
 * One room's rows as they stand, as a new device or one below the trim floor is sent them
 * (plan/api-redesign.md, 15.1 part 7): pages of the snapshot codec, each row with the checkpoint
 * of every document it is a row of, the key holder's signed statement over all of them, and how
 * far each author's run goes for these rows alone. A room that keeps no row has a set too, of
 * one empty page: a reader is told a room of its slice holds nothing by a statement, never by
 * silence.
 */
export interface StandingSet {
  /** The room the rows are in; `""` for rows in no partition. */
  readonly room: string;
  readonly pages: readonly Uint8Array[];
  /**
   * The key holder's signed statement, `[core, sig]`: the partition, the hash of the rows and of
   * the documents' checkpoints, the positions.
   */
  readonly statement: Uint8Array;
  /**
   * Per author who writes in this room, how far that author's whole run goes for a reader of
   * this room alone. A reader of several rooms may adopt, per author, the lowest any of its
   * rooms' sets names: a position stands only for rows that were carried. Below every document
   * update of the room no snapshot holds: that update still reaches the reader as an event.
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
  /** The server's documents: what a row with a document column is sent with. */
  readonly docs?: StandingDocs | undefined;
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
  const documents = createRoomDocs(driver, deps.docs);
  /** Per room, the statement over its rows as they stood at one stamp. */
  const signed = new Map<
    string,
    { readonly stamp: number; readonly stateHash: Uint8Array } & Pick<
      StandingSet,
      "statement" | "coverage"
    >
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

  /**
   * One room's rows with their documents, as of one stamp: the checkpoints are made after the
   * rows are read, and an event that lands meanwhile has the whole read made again, so the
   * positions are never ahead of what a document carries.
   */
  const carried = async (room: string) => {
    for (let tries = 0; ; tries += 1) {
      // the rows in the connection's turn, with no transaction open; the documents after it,
      // each given its snapshot in a transaction of its own
      const { coverage, stamp, found } = await onConnection(driver, () => settled(room));
      const held = found.flatMap((row) => decoded(row) ?? []);
      const own = held.filter(({ table }) => deps.withheld?.has(table) !== true);
      const built = await standingPages(own, deps.pageRows ?? PAGE_ROWS, deps.docs);
      const floor = await documents.uncovered(room);
      if (deps.stamp(room) === stamp) return { coverage, stamp, held, own, built, floor };
      if (tries >= MOST_READS)
        throw new Failure({ message: "the room's rows moved under every read of them" });
    }
  };

  /** Keep encoded pages and the hash while the other rooms are read. */
  const read = async (room: string) => {
    const { coverage, stamp, held, own, built, floor } = await carried(room);
    if (built === undefined) return undefined;
    const gated = held.filter(({ table }) => deps.withheld?.has(table) === true);
    const plain = built.documents.length === 0 && floor.size === 0;
    const cached = plain ? signed.get(room) : undefined;
    const kept = cached?.stamp === stamp ? cached : undefined;
    const stateHash =
      kept?.stateHash ??
      checkpointHash(
        own.map(({ table, key, record }) => ({ table, key, record: encodeRecord(record) })),
        built.documents,
      );
    return { room, stamp, pages: built.pages, coverage, floor, gated, plain, stateHash, kept };
  };

  type ReadRoom = NonNullable<Awaited<ReturnType<typeof read>>>;

  /** A cached statement is reusable only when the reader can adopt the same positions. */
  const sign = (read: ReadRoom, ceiling: Cursors, floor: Cursors): StandingSet => {
    const { room, stamp, pages, stateHash, kept } = read;
    const capped = new Map<PeerId, SeqNum>();
    for (const [author, seq] of read.coverage) {
      const bound = ceiling.get(author);
      if (bound !== undefined) capped.set(author, seq < bound ? seq : bound);
    }
    const coverage = lowered(capped, floor);
    if (
      kept &&
      kept.coverage.size === coverage.size &&
      [...coverage].every(([author, seq]) => kept.coverage.get(author) === seq)
    )
      return { room, pages, statement: kept.statement, coverage };
    const statement = issueCheckpoint(holder, {
      // SAFETY: a room's name is the key of the partition it serves
      ...(room !== "" && { partition: room as PartitionKey }),
      stateHash,
      coverage,
      now: now(),
    });
    if (read.plain) signed.set(room, { stamp, stateHash, statement, coverage });
    return { room, pages, statement, coverage };
  };

  return {
    /**
     * `ceiling` as a trim of `room` may take it, or `undefined` when the room keeps its whole
     * history: one sealed to the server, whose rows are not its record, and one that holds a
     * document too large for a page. A document update no snapshot holds keeps its event, and
     * every author's ceiling stops below theirs.
     */
    trimmable: (
      room: string,
      ceiling: Cursors,
      olderThan: Temporal.Instant,
    ): Promise<Result<Cursors | undefined, StoreFailure>> =>
      attempt("the room's documents could not be read", async () => {
        if (deps.sealed?.(room) === true) return undefined;
        // Materialising the tail can itself put a snapshot over the page limit.
        const reach = await documents.trimmable(room, ceiling, olderThan);
        return (await documents.oversize(room)) ? undefined : reach;
      }),
    /**
     * The rows of every room named and the statement over each; `undefined` when a room is
     * sealed, or holds a document that cannot be carried now. Read in the connection's turn,
     * with no transaction open: every event a position counts is one whose rows the read sees.
     * Each room is read in a turn of its own.
     */
    read: (
      rooms: readonly string[],
      runs: () => Cursors,
    ): Promise<Result<StandingRows | undefined, StoreFailure>> =>
      attempt("the rows as they stand could not be read", async () => {
        // An absent author can mean the first write is waiting. Bound all statements by
        // the whole slice before reading it, including document gaps at position zero.
        const initial = runs();
        const held: ReadRoom[] = [];
        const floor = new Map<PeerId, SeqNum>();
        const gated: KeyedRecord[] = [];
        if (rooms.some((room) => deps.sealed?.(room) === true)) return undefined;
        for (const room of rooms) {
          const found = await read(room);
          if (found === undefined) return undefined;
          held.push(found);
          for (const [author, seq] of found.floor)
            if (seq < (floor.get(author) ?? Infinity)) floor.set(author, seq);
          gated.push(...found.gated);
        }
        // A commit can reach the rooms while the first query awaits its turn. Count it
        // only if all the rows in this slice still match their individual reads.
        const stable = held.every(({ room, stamp }) => deps.stamp(room) === stamp);
        const ceiling = stable ? runs() : initial;
        return { sets: held.map((room) => sign(room, ceiling, floor)), gated };
      }),
  };
}
