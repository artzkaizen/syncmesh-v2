import { pgTable, text } from "drizzle-orm/pg-core";
import { syncedColumns } from "syncmesh/advanced";

/**
 * The app's own tables, declared once. The server reads and writes them in Postgres; a device
 * holds the same rows in its own SQLite; drizzle-kit migrates them.
 */
export const notes = pgTable("notes", {
  id: text().primaryKey(),
  body: text().notNull(),
  /** The member who wrote it: a better-auth user id. */
  authorId: text().notNull(),
  authorName: text().notNull(),
  ...syncedColumns(),
});
