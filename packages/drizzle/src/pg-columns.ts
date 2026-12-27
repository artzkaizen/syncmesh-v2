import { PARTITION_COLUMN } from "@syncmesh/schema";
import { text } from "drizzle-orm/pg-core";

/**
 * The columns syncmesh keeps on a synced Postgres table, for a table your own migrations own.
 * Spread them into the `pgTable` and drizzle-kit creates and keeps them like any other column;
 * `drizzleTable` leaves them out of the manifest, since they are not app data.
 *
 * @example
 * export const notes = pgTable("notes", {
 *   id: text().primaryKey(),
 *   body: text().notNull(),
 *   ...syncedColumns(),
 * });
 */
export const syncedColumns = () => ({ [PARTITION_COLUMN]: text(PARTITION_COLUMN) });
