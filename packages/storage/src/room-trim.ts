import type { Cursors, StoreFailure } from "@syncmesh/engine";
import type { Result } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";

import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { serverLogSql } from "./server-log-sql.js";
import { attempt, inTransaction } from "./sql.js";

/**
 * Deletes one room's synced events at or below `ceiling` and stamped before `olderThan`, and
 * remembers per author the highest sequence gone, for the room and for the log: what a room's
 * `compactBelow` does to the one log. Events of other rooms, and of no partition, are left.
 * Answers how many went.
 */
export const trimRoom = (
  driver: SqlDriver,
  room: string,
  ceiling: Cursors,
  olderThan: Temporal.Instant,
): Promise<Result<number, StoreFailure>> => {
  const sql = serverLogSql(driver);
  const { events } = driverDialect(driver);
  const bind = [room, olderThan.epochMilliseconds, JSON.stringify(Object.fromEntries(ceiling))];
  return attempt("compactBelow failed", () =>
    inTransaction(driver, async () => {
      const groups = await driver.all(sql.selectTrimmable, bind);
      let removed = 0;
      for (const [peer, max, count] of groups) {
        await driver.run(sql.upsertFloor, [room, peer ?? null, max ?? null]);
        // the log's own floor, so a trimmed event that is sent again is not stored again
        await driver.run(events.upsertFloor, [
          peer ?? null,
          0,
          max ?? null,
          olderThan.epochMilliseconds,
          0,
        ]);
        removed += Number(count);
      }
      if (removed > 0) await driver.run(sql.deleteTrimmable, bind);
      return removed;
    }),
  );
};
