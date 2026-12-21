import type { Cursors, DocAddress } from "@syncmesh/engine";
import type { ColumnName, KeyedRecord, PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { PageCheckpoint, PageDocs } from "@syncmesh/wire";

import { parsePeerId } from "@syncmesh/kernel";
import { encodeSnapshotPage, encodeSnapshotRows } from "@syncmesh/wire";

import type { SqlDriver, SqlRow, SqlValue } from "./driver.js";

import { logPlacement, logTable, stateTable } from "./namespace.js";
import { onConnection } from "./sql.js";

/**
 * The documents of a room's rows as they stand (plan/api-redesign.md, 15.1 part 7): the pages
 * that carry each document's checkpoint beside its row, and what the doc log says of a room's
 * events, which is what its positions and its trim are held to.
 *
 * @module
 */

/** How a server's rooms reach its documents. */
export interface StandingDocs {
  /** The tables with a document column. */
  readonly tables: ReadonlySet<string>;
  /**
   * A checkpoint for each document of `rows` the server holds a snapshot of, signed by its own
   * key; `complete` false when one could not be read. Absent on a server that runs no document
   * runtime: its rows carry no document, and every document update stays an event.
   */
  readonly stand?: ((rows: readonly KeyedRecord[]) => Promise<PageDocs>) | undefined;
  /** Writes the snapshot of each document named, so its updates no longer need their events. */
  readonly cover?: ((docs: readonly DocAddress[]) => Promise<void>) | undefined;
}

/** The most bytes of checkpoints one page carries before the next row starts another: 4 MiB. */
export const PAGE_DOC_BYTES = 4 * 1024 * 1024;

/**
 * The largest checkpoint a page carries at all: 6 MiB, which with its row and the statement is
 * still one relay frame. A room that holds a document past it is served no rows as they stand
 * and keeps its whole history.
 */
export const MOST_DOC_BYTES = 6 * 1024 * 1024;

const bytes = (checkpoints: readonly PageCheckpoint[]): number =>
  checkpoints.reduce((n, c) => n + c.checkpoint.length + c.snapshot.length, 0);

/** A room's pages, and the signed checkpoints they carry: what its statement names beside the rows. */
export interface StandingPages {
  readonly pages: readonly Uint8Array[];
  readonly documents: readonly Uint8Array[];
}

/**
 * `rows` as pages of at most `size` rows, each row with the checkpoints of its documents. A page
 * with no document is the rows alone, byte for byte what a room without documents sends.
 * `undefined` when a document could not be read, or is too large for a page: the room is served
 * no rows as they stand this time.
 */
export async function standingPages(
  rows: readonly KeyedRecord[],
  size: number,
  docs: StandingDocs | undefined,
): Promise<StandingPages | undefined> {
  const pages: Uint8Array[] = [];
  const documents: Uint8Array[] = [];
  let held: KeyedRecord[] = [];
  let carried: PageCheckpoint[] = [];
  const close = (): void => {
    pages.push(
      carried.length === 0
        ? encodeSnapshotRows(held)
        : encodeSnapshotPage({ rows: held, docs: { checkpoints: carried, complete: true } }),
    );
    held = [];
    carried = [];
  };
  for (const row of rows) {
    const stood =
      docs?.stand !== undefined && docs.tables.has(row.table) ? await docs.stand([row]) : undefined;
    if (stood?.complete === false) return undefined;
    const checkpoints = stood?.checkpoints ?? [];
    if (checkpoints.some((c) => bytes([c]) > MOST_DOC_BYTES)) return undefined;
    const full = held.length >= size || bytes(carried) + bytes(checkpoints) > PAGE_DOC_BYTES;
    if (full && held.length > 0) close();
    held.push(row);
    carried.push(...checkpoints);
    documents.push(...checkpoints.map((c) => c.checkpoint));
  }
  if (held.length > 0 || pages.length === 0) close();
  return { pages, documents };
}

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- the three names the doc log wrote from the same brands */
const address = ([table, key, column]: SqlRow): DocAddress => ({
  table: String(table) as TableName,
  key: String(key) as RowKey,
  column: String(column) as ColumnName,
});
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The statements that read a room's documents out of the doc log, in one dialect. */
function roomDocsSql(driver: SqlDriver) {
  const pg = driver.dialect === "postgres";
  const events = pg ? "syncmesh.events" : logTable("events", logPlacement(driver));
  const log = stateTable("doc_log", driver.dialect);
  const rows = stateTable("state_rows", driver.dialect);
  const snapshots = stateTable("doc_snapshots", driver.dialect);
  const bind = (n: number) => (pg ? `$${String(n)}` : `?${String(n)}`);
  const ceiling = pg
    ? `COALESCE((SELECT f.value::bigint FROM jsonb_each_text(${bind(3)}::text::jsonb) AS f WHERE f.key = e.peer), 0)`
    : `COALESCE((SELECT value FROM json_each(${bind(3)}) WHERE key = e.peer), 0)`;
  const inRoom = `FROM ${log} AS l JOIN ${events} AS e
    ON e.room = ${bind(1)} AND e.peer = l.author AND e.seq = l.seq AND e.local = 0`;
  return {
    index: pg
      ? `CREATE INDEX IF NOT EXISTS doc_log_uncovered ON ${log} (author, seq) WHERE state <> 'covered'`
      : `CREATE INDEX IF NOT EXISTS syncmesh_doc_log_uncovered ON ${log} (author, seq) WHERE state <> 'covered'`,
    /** `author, MIN(seq)` of the room's document updates no snapshot holds. Binds `(room)`. */
    uncovered: `SELECT l.author, MIN(l.seq) ${inRoom} WHERE l.state <> 'covered' GROUP BY l.author`,
    /** The documents with an update still in the tail among the events a trim would take. Binds `(room, before_ms, ceilings)`. */
    tails: `SELECT DISTINCT l.tbl, l.key, l.col ${inRoom}
      WHERE l.state = 'tail' AND e.hlc_ms < ${bind(2)} AND e.seq <= ${ceiling}`,
    /** A row when a document of the room has a snapshot past a size. Binds `(room, bytes)`. */
    oversize: `SELECT 1 FROM ${rows} AS r JOIN ${snapshots} AS d ON d.tbl = r.tbl AND d.key = r.key
      WHERE r.partition = ${bind(1)} AND LENGTH(d.bytes) > ${bind(2)} LIMIT 1`,
  };
}

/**
 * What the doc log says of each room's events, read from the database. Each read takes the
 * connection's turn for itself: a document is given its snapshot in a transaction of its own,
 * between them.
 */
export function createRoomDocs(driver: SqlDriver, docs: StandingDocs | undefined) {
  const sql = roomDocsSql(driver);
  const documented = docs !== undefined && docs.tables.size > 0;
  let indexed: Promise<void> | undefined;
  /** The index the room reads are answered from, made once: only a server with rooms needs it. */
  const ready = (): Promise<void> =>
    (indexed ??= onConnection(driver, () => driver.run(sql.index)));
  const all = async (statement: string, bound: readonly SqlValue[]) => {
    await ready();
    return onConnection(driver, () => driver.all(statement, bound));
  };

  /**
   * Per author, the sequence just below their first document update in `room` that no snapshot
   * holds: the positions a statement over the room's rows may claim, and a trim may reach, stop
   * there. An author with none is absent.
   */
  const uncovered = async (room: string): Promise<Cursors> => {
    const floor = new Map<PeerId, SeqNum>();
    if (!documented) return floor;
    for (const [author, lowest] of await all(sql.uncovered, [room])) {
      const peer = parsePeerId(String(author));
      // SAFETY: one below a positive sequence; zero holds the author back entirely
      const below = (Number(lowest) - 1) as SeqNum;
      if (peer.isOk() && Number.isSafeInteger(below) && below >= 0) floor.set(peer.value, below);
    }
    return floor;
  };

  return {
    documented,
    uncovered,
    /** Whether a document of `room` is too large for a page: its rows cannot stand for it. */
    oversize: async (room: string): Promise<boolean> =>
      documented && (await all(sql.oversize, [room, MOST_DOC_BYTES])).length > 0,
    /**
     * `ceiling` as a trim of `room` may take it: each document with an update among the events
     * at or below it is given its snapshot first, and what is still held by no snapshot keeps
     * its events.
     */
    trimmable: async (
      room: string,
      ceiling: Cursors,
      olderThan: Temporal.Instant,
    ): Promise<Cursors> => {
      if (!documented) return ceiling;
      const bound = [
        room,
        olderThan.epochMilliseconds,
        JSON.stringify(Object.fromEntries(ceiling)),
      ];
      const tails = await all(sql.tails, bound);
      if (tails.length > 0) await docs.cover?.(tails.map(address));
      return lowered(ceiling, await uncovered(room));
    },
  };
}

/** `cursors` with each author `floor` names held at or below it; an author held at zero is left out. */
export function lowered(cursors: Cursors, floor: Cursors): Cursors {
  if (floor.size === 0) return cursors;
  const out = new Map(cursors);
  for (const [author, below] of floor) {
    if ((out.get(author) ?? 0) <= below) continue;
    if (below === 0) out.delete(author);
    else out.set(author, below);
  }
  return out;
}

export type RoomDocs = ReturnType<typeof createRoomDocs>;
