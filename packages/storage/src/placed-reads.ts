import type { Cursors, EventStore, StoreFailure, StoredEvent } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";

import type { SqlDriver, SqlRow } from "./driver.js";
import type { Positioned } from "./holes.js";

import { serverLogSql } from "./server-log-sql.js";
import { eventRoom } from "./server-log.js";
import { attempt } from "./sql.js";

/** What a placed read borrows from the store it reads for. */
export interface PlacedReader {
  /** A read of the log checked for holes the log was not written with (D39): `readWhole`, bound. */
  readonly whole: <E extends Positioned>(
    select: () => Promise<Result<readonly E[], StoreFailure>>,
    start: (peer: PeerId) => number,
  ) => Promise<Result<readonly E[], StoreFailure>>;
  /** `(core, local, sig)` rows back to the entries that were stored. */
  readonly decode: (rows: readonly SqlRow[]) => Result<StoredEvent[], StoreFailure>;
}

/**
 * `EventStore.allSince` over a log in the one-copy layout. The whole synced tail and the local
 * tail are checked for holes as any log's are. A read for named partitions answers the events of
 * those rooms and of none, and is not: the run of one room has the gaps the other rooms fill.
 */
export function placedSince(
  driver: SqlDriver,
  { whole, decode }: PlacedReader,
  cursors: Cursors,
  scope: "synced" | "local",
  partitions: readonly PartitionKey[] | undefined,
): ReturnType<EventStore["allSince"]> {
  const sql = serverLogSql(driver);
  const above = JSON.stringify(Object.fromEntries(cursors));
  const decoded = (text: string, bind: readonly string[]) =>
    attempt("allSince failed", () => driver.all(text, bind)).then((rows) => rows.andThen(decode));
  const start = (peer: PeerId) => cursors.get(peer) ?? 0;
  if (scope === "local") return whole(() => decoded(sql.selectLocalTail, [above]), start);
  if (partitions === undefined) return whole(() => decoded(sql.selectTail, [above]), start);
  const rooms = JSON.stringify([...new Set(["", ...partitions.map(eventRoom)])]);
  return decoded(sql.selectSlice, [rooms, above]);
}
