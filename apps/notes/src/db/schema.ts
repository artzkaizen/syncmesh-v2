import { pgTable, text } from "drizzle-orm/pg-core";

import { organization } from "./auth-schema.js";

/**
 * The app's own tables, declared once, with nothing from syncmesh in them. The server reads and
 * writes them in Postgres; a device holds the same rows in its own SQLite; drizzle-kit migrates
 * them.
 */
export const notes = pgTable("notes", {
  id: text().primaryKey(),
  /**
   * The organization the note is in: better-auth's own row. syncmesh fills it from the call.
   * No cascade: the database never deletes a synced row by itself.
   */
  organizationId: text()
    .notNull()
    .references(() => organization.id),
  body: text().notNull(),
  /** The member who wrote it: a better-auth user id. */
  authorId: text().notNull(),
  authorName: text().notNull(),
});
