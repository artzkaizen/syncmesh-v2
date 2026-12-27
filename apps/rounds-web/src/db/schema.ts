import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const patients = sqliteTable("patients", {
  id: text().primaryKey(),
  practiceId: text().notNull(),
  name: text().notNull(),
  bed: text().notNull(),
});

/**
 * A reading is never edited. A correction is a new row that names the one it amends, so two
 * people who write about the same patient while apart both keep what they wrote.
 */
export const observations = sqliteTable("observations", {
  id: text().primaryKey(),
  practiceId: text().notNull(),
  patientId: text().notNull(),
  code: text().notNull(),
  value: text().notNull(),
  takenAt: integer({ mode: "timestamp_ms" }).notNull(),
  authorId: text().notNull(),
  amends: text(),
});
