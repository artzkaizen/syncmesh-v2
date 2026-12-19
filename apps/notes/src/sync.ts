// What syncs, who may do what, and every read and write. Imported by the server and by the client.
import { sqliteReplica } from "@syncmesh/drizzle";
import { partition, ranked, syncSchema } from "@syncmesh/procedures";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { notes as notesTable } from "./db/schema.js";

/**
 * The roles are better-auth's own, most senior first. Above them is the server's own node, which
 * no person holds: an event the server writes for a signed-in member is still the server's, until
 * an event can name the user it was written for.
 */
export const organization = partition("organization", {
  roles: ranked("server", "owner", "admin", "member"),
});

export const schema = syncSchema({
  // what the server vouches for about whoever is acting, beside their id and role
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notesTable,
      partition: organization,
      allow: ({ user, row, and, or, eq, changesOnly }) => ({
        read: user.role("member"),
        // nobody writes in another member's name
        insert: or(
          user.role("server"),
          and(user.role("member"), eq(row.authorId, user.id), eq(row.authorName, user.name)),
        ),
        // the author may change the body, and nothing else: not the author
        update: and(eq(row.authorId, user.id), changesOnly(row.body)),
        delete: user.role("admin"),
      }),
    },
  },
});

const { query, mutation } = schema;

/** The same table as a device holds it, which is what a body reads and writes through. */
const notes = sqliteReplica(schema.tables.notes);

export const procedures = {
  notes: {
    list: query
      .partition(organization)
      .http({ method: "GET", path: "/organizations/{organizationId}/notes" })
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),

    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string().trim().min(1) }))
      .output(z.object({ id: z.string() }))
      .http({ method: "POST", path: "/organizations/{organizationId}/notes" })
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({
          id: input.id,
          body: input.body,
          authorId: user.id,
          authorName: user.name,
        });
        return { id: input.id };
      }),

    remove: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .http({ method: "DELETE", path: "/organizations/{organizationId}/notes/{id}" })
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
  },
};
