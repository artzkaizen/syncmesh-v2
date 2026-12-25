import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";

/** Notes on a site, each its author's to write: what a group with no server shares. */
export const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  siteId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});
export const site = partition("site", { roles: ranked("owner", "member") });
export const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: site,
      allow: ({ user, row, and, eq: same }) => ({
        read: user.role("member"),
        insert: and(user.role("member"), same(row.authorId, user.id)),
        update: user.role("member"),
        delete: user.role("owner"),
      }),
    },
  },
});

/** The same notes, changed by whoever wrote them: a rule that reads the row it is about. */
export const authored = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: site,
      allow: ({ user, row, eq: same }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: same(row.authorId, user.id),
        delete: user.role("owner"),
      }),
    },
  },
});
