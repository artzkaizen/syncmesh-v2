import type { StoreFailure } from "@syncmesh/engine";
import type { PeerId, SyncEvent } from "@syncmesh/kernel";

import { parseEventId, parsePartitionKey } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { SqlDriver, SqlRow, SqlValue } from "./driver.js";
import type { WaitingSql } from "./waiting-sql.js";

import { eventRoom } from "./server-log.js";
import { attempt, onConnection } from "./sql.js";

/** One event by its author and number, in the one partition it is sought in. */
export type Placed = Pick<SyncEvent, "peerId" | "seqNum" | "partition">;

export interface PlacedReading {
  readonly event: Placed;
  /** The log holds it, and in that partition. */
  readonly held: boolean;
  /** The highest number of the author's that the log holds there, or was trimmed to; 0 for none. */
  readonly top: number;
}

/** What a server's database says of the events its waiting writes refer to (D53). */
export interface SoughtEvents {
  /** The events some write waits for, each in the write's own partition. */
  readonly awaited: () => Promise<Result<readonly Placed[], StoreFailure>>;
  /** Of the events sought, each in one partition, what the log holds of them there. */
  readonly placed: (
    sought: readonly Placed[],
  ) => Promise<Result<readonly PlacedReading[], StoreFailure>>;
}

/**
 * An event a write waits for, kept among the rows writes wait for: under the write's own
 * partition after a space, which starts the name of no table. So an event of another partition
 * is never the one waited for.
 */
export const awaitedTable = (partition: SyncEvent["partition"]): string => ` ${partition ?? ""}`;

/** An event sought as `selectPlaced` binds it and gives it back. */
const placedKey = ({ peerId, seqNum, partition }: Placed) =>
  [peerId, Number(seqNum), partition ?? ""] as const;

/** A cell of `selectPlaced` as it was bound: a number comes back as text from some drivers. */
const cell = (value: SqlValue, at: number) => (at === 1 ? Number(value) : String(value));

/** `EXISTS` in either dialect: a number on SQLite, a boolean on Postgres. */
const isTrue = (value: SqlRow[number] | undefined): boolean =>
  value !== undefined && value !== null && ["1", "true", "t"].includes(String(value));

/**
 * Reads the events writes wait for. Each is sought in one partition alone, and one the log holds
 * in another reads as one it does not hold.
 */
export function createAwaitedEvents(
  driver: SqlDriver,
  sql: Pick<WaitingSql, "selectAwaited" | "selectAwaitedOf" | "selectPlaced">,
): SoughtEvents & {
  /** What is waited for of one author's in one partition, up to an event that has arrived there. */
  readonly awaitedUpTo: (arrived: Placed) => Promise<readonly (readonly [string, string])[]>;
} {
  return {
    awaitedUpTo: async ({ peerId, seqNum, partition }) => {
      const table = awaitedTable(partition);
      const found = await driver.all(sql.selectAwaitedOf, [table, peerId satisfies PeerId]);
      return found.flatMap(([id]) => {
        const event = parseEventId(String(id)).unwrapOr(undefined);
        return event !== undefined && event.seqNum <= seqNum ? [[table, String(id)] as const] : [];
      });
    },
    awaited: () =>
      attempt("the waiting writes could not be read", () =>
        onConnection(driver, () => driver.all(sql.selectAwaited)),
      ).then((rows) =>
        rows.map((found) =>
          found.flatMap(([table, id]): Placed[] => {
            const event = parseEventId(String(id)).unwrapOr(undefined);
            const partition = parsePartitionKey(String(table).slice(1)).unwrapOr(undefined);
            if (event === undefined) return [];
            const { peerId, seqNum } = event;
            return [partition === undefined ? { peerId, seqNum } : { peerId, seqNum, partition }];
          }),
        ),
      ),
    placed: (sought) => {
      if (sought.length === 0) return Promise.resolve(Result.ok([]));
      const bound = sought.map((event) => [...placedKey(event), eventRoom(event.partition)]);
      return attempt("the log could not be read", () =>
        onConnection(driver, () => driver.all(sql.selectPlaced, [JSON.stringify(bound)])),
      ).then((rows) =>
        rows.map((found) => {
          const read = new Map(
            found.map((row) => [JSON.stringify(row.slice(0, 3).map(cell)), row]),
          );
          return sought.map((event) => {
            const row = read.get(JSON.stringify(placedKey(event)));
            const top = Math.max(Number(row?.[4] ?? 0), Number(row?.[5] ?? 0));
            return { event, held: isTrue(row?.[3]), top };
          });
        }),
      );
    },
  };
}
