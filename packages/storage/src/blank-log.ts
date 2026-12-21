import type { StoreFailure, StoredEvent } from "@syncmesh/engine";
import type { PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";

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
  /** Records blanks about to be stored: their ids, tags and the rows they name. */
  readonly record: (blanks: readonly StoredEvent[]) => Promise<Result<void, StoreFailure>>;
  /** The blank at one id, with the tag it was issued under; `undefined` when there is none. */
  readonly read: (
    author: PeerId,
    seq: SeqNum,
  ) => Promise<{ readonly tag: string; readonly entry: StoredEvent } | undefined>;
  /** Which of these rows a blank names, each as `table\0key`. */
  readonly named: (rows: readonly (readonly [TableName, RowKey])[]) => Promise<ReadonlySet<string>>;
  /** Forgets one room's blanks stamped before `before`: their events went with the trim. */
  readonly trim: (room: string, before: Temporal.Instant) => Promise<Result<void, StoreFailure>>;
  /** Per room, how many blanks are kept. */
  readonly counts: () => Promise<Result<ReadonlyMap<string, number>, StoreFailure>>;
}

/** The blank records of a server over its database; the tables are `openWaitingStore`'s. */
export function createBlankLog(driver: SqlDriver): BlankLog {
  const sql = waitingSql(driver);
  return {
    record: (blanks) =>
      attempt("a blank could not be recorded", () =>
        inTransaction(driver, async () => {
          for (const { event } of blanks) {
            const { peerId, seqNum, blank, hlc } = event;
            if (blank === undefined) continue;
            await driver.run(sql.insertBlank, [
              peerId,
              seqNum,
              eventRoom(event.partition),
              blank.tag,
              hlc[0].epochMilliseconds,
            ]);
            for (const [table, key] of blank.touched)
              await driver.run(sql.insertBlankRow, [table, key, peerId, seqNum]);
          }
        }),
      ),
    read: async (author, seq) => {
      const found = await attempt("a blank could not be read", () =>
        onConnection(driver, async () => {
          const [ruled] = await driver.all(sql.selectBlank, [author, seq]);
          if (ruled === undefined) return undefined;
          const [row] = await driver.all(sql.selectEntry, [author, seq]);
          return row === undefined ? undefined : { tag: String(ruled[0]), row };
        }),
      );
      if (found.isErr() || found.value === undefined) return undefined;
      const entry = decodeStoredEvent(found.value.row);
      return entry.isOk() ? { tag: found.value.tag, entry: entry.value } : undefined;
    },
    named: async (rows) => {
      const found = await attempt("the blanks' rows could not be read", () =>
        onConnection(driver, () => driver.all(sql.selectBlankRows, [JSON.stringify(rows)])),
      );
      return new Set(
        found.unwrapOr([]).map(([table, key]) => `${String(table)}\u0000${String(key)}`),
      );
    },
    trim: (room, before) =>
      attempt("the blanks could not be trimmed", () =>
        inTransaction(driver, async () => {
          const bind = [room, before.epochMilliseconds];
          await driver.run(sql.trimBlankRows, bind);
          await driver.run(sql.trimBlanks, bind);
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
