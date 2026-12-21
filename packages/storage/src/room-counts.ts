import type { SqlDriver } from "./driver.js";

import { logPlacement, logTable } from "./namespace.js";
import { attempt, inTransaction } from "./sql.js";

/**
 * Count only events the database actually inserted, including blanks. Each total
 * outlives a trim. Existing one-copy databases start their new visibility lineage
 * with the events still present. Later opens read one number per room.
 */
export function roomCounts(driver: SqlDriver) {
  const log = (name: string) => logTable(name, logPlacement(driver));
  const totals = log("room_totals");
  const events = log("events");
  const meta = log("meta");
  const sqlite = (name: string) => (driver.log === "inline" ? log(name) : name);
  return attempt("room positions could not be opened", () =>
    inTransaction(driver, async () => {
      const installed = await driver.all(`SELECT value FROM ${meta} WHERE key = 'room-totals'`);
      if (installed.length === 0) {
        await driver.run(
          `CREATE TABLE IF NOT EXISTS ${totals} (room TEXT PRIMARY KEY, total BIGINT NOT NULL)`,
        );
        await driver.run(`INSERT INTO ${totals} (room, total)
          SELECT room, COUNT(*) FROM ${events} WHERE local = 0 GROUP BY room
          ON CONFLICT (room) DO NOTHING`);
        if (driver.dialect === "postgres") {
          await driver.run(`CREATE OR REPLACE FUNCTION syncmesh.count_room_events()
            RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              INSERT INTO syncmesh.room_totals (room, total)
              SELECT room, COUNT(*) FROM added WHERE local = 0 GROUP BY room
              ON CONFLICT (room) DO UPDATE SET total = syncmesh.room_totals.total + excluded.total;
              RETURN NULL;
            END $$`);
          await driver.run(`CREATE TRIGGER count_room_events AFTER INSERT ON syncmesh.events
            REFERENCING NEW TABLE AS added FOR EACH STATEMENT
            EXECUTE FUNCTION syncmesh.count_room_events()`);
        } else {
          await driver.run(`CREATE TRIGGER IF NOT EXISTS ${log("count_room_events")}
            AFTER INSERT ON ${sqlite("events")} WHEN NEW.local = 0 BEGIN
            INSERT INTO ${sqlite("room_totals")} (room, total) VALUES (NEW.room, 1)
            ON CONFLICT (room) DO UPDATE SET total = total + 1;
            END`);
        }
        await driver.run(`INSERT INTO ${meta} (key, value) VALUES ('room-totals', '1')`);
      }
      const counts = new Map<string, number>();
      for (const [room, total] of await driver.all(`SELECT room, total FROM ${totals}`))
        counts.set(String(room), Number(total));
      return counts;
    }),
  );
}
