import type { StoreFailure, StoredEvent } from "@syncmesh/engine";
import type { PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { SqlDriver } from "./driver.js";

import { decodeStoredEvent } from "./event-store.js";
import { eventRoom } from "./server-log.js";
import { attempt, inTransaction, onConnection } from "./sql.js";
import { waitingSql } from "./waiting-sql.js";

/**
 * What a one-copy server remembers of the blanks it issued, beside the blanks themselves in its
 * log: which ids are blanks and why, and which rows each names. Kept as long as history is, and
 * trimmed with it (plan/api-redesign.md, 15.0 part 3).
 */
export interface BlankLog {
  /**
   * Records blanks the log has stored: their ids and tags, and of the rows each names the ones
   * its write inserted. A row a refused write would have made is not on its way from that author.
   */
  readonly record: (
    blanks: readonly {
      readonly blank: StoredEvent;
      readonly inserted: readonly (readonly [TableName, RowKey])[];
    }[],
    /** The log's position once it held them: what a reader's own position is compared with. */
    at: number,
  ) => Promise<Result<void, StoreFailure>>;
  /**
   * The blanks the log stored after position `at`, in the rooms named: what a reader that was
   * last here at that position has not been offered, whatever its own positions say.
   */
  readonly since: (
    at: number,
    rooms: readonly string[],
  ) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** What the log holds at one id, a blank or the event itself; `undefined` when it holds neither. */
  readonly stored: (author: PeerId, seq: SeqNum) => Promise<StoredEvent | undefined>;
  /** Which of these rows a blanked write of `author`'s own would have inserted, each as `table\0key`. */
  readonly named: (
    rows: readonly (readonly [TableName, RowKey])[],
    author: PeerId,
  ) => Promise<ReadonlySet<string>>;
  /**
   * Forgets one room's blank records whose blank the log no longer holds: a record goes with the
   * history it stood in, by the same trim, and never before it.
   */
  readonly trim: (room: string) => Promise<Result<void, StoreFailure>>;
  /** Per room, how many blanks are kept. */
  readonly counts: () => Promise<Result<ReadonlyMap<string, number>, StoreFailure>>;
}

/** The blank records of a server over its database; the tables are `openWaitingStore`'s. */
export function createBlankLog(driver: SqlDriver): BlankLog {
  const sql = waitingSql(driver);
  return {
    since: (at, rooms) =>
      attempt("the blanks could not be read", () =>
        onConnection(driver, () => driver.all(sql.selectBlanksSince, [at, JSON.stringify(rooms)])),
      ).then((rows) => rows.andThen((found) => Result.all(found.map(decodeStoredEvent)))),
    record: (blanks, at) =>
      attempt("a blank could not be recorded", () =>
        inTransaction(driver, async () => {
          for (const { blank, inserted } of blanks) {
            const { peerId, seqNum, hlc } = blank.event;
            if (blank.event.blank === undefined) continue;
            await driver.run(sql.insertBlank, [
              peerId,
              seqNum,
              eventRoom(blank.event.partition),
              blank.event.blank.tag,
              hlc[0].epochMilliseconds,
              at,
            ]);
            for (const [table, key] of inserted)
              await driver.run(sql.insertBlankRow, [table, key, peerId, seqNum]);
          }
        }),
      ),
    stored: async (author, seq) => {
      const found = await attempt("a stored entry could not be read", () =>
        onConnection(driver, () => driver.all(sql.selectEntry, [author, seq])),
      );
      const [row] = found.unwrapOr([]);
      return row === undefined ? undefined : decodeStoredEvent(row).unwrapOr(undefined);
    },
    named: async (rows, author) => {
      const found = await attempt("the blanks' rows could not be read", () =>
        onConnection(driver, () => driver.all(sql.selectBlankRows, [JSON.stringify(rows), author])),
      );
      return new Set(
        found.unwrapOr([]).map(([table, key]) => `${String(table)}\u0000${String(key)}`),
      );
    },
    trim: (room) =>
      attempt("the blanks could not be trimmed", () =>
        inTransaction(driver, async () => {
          await driver.run(sql.trimBlankRows, [room]);
          await driver.run(sql.trimBlanks, [room]);
        }),
      ),
    counts: () =>
      attempt("the blanks could not be counted", () =>
        onConnection(driver, () => driver.all(sql.countBlanks)),
      ).then((rows) =>
        rows.map((found) => new Map(found.map(([room, count]) => [String(room), Number(count)]))),
      ),
  };
}
