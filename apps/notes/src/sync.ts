import { sqliteReplica } from "@syncmesh/drizzle";
import { procedure } from "@syncmesh/procedures";
import { drizzleTable, ladder, partition, syncSchema } from "@syncmesh/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { notes as notesTable } from "./db/schema.js";

/**
 * What syncs, who may do what, and every read and write the app performs. Shared by the server
 * and every device: one definition of each.
 */

/**
 * An organization is what a device holds a copy of. The roles are better-auth's own, senior
 * first, so a member's role in the organization is the role these rules are judged by. Above
 * them is the server's own node, which no person holds.
 */
export const org = partition("org", { roles: ladder("server", "owner", "admin", "member") });

export const schema = syncSchema({
  tables: {
    notes: drizzleTable(notesTable, {
      partition: org,
      allow: ({ role, owner, claim, all, any }) => ({
        // Any member reads and edits.
        $default: role("member"),
        // A note carries its writer's own id and name, as their grant states them: nobody writes
        // in another member's name. The server writes for a signed-in member who called a route,
        // after judging this same rule for that member.
        insert: any(
          role("server"),
          all(role("member"), owner("authorId"), claim("name").equals("authorName")),
        ),
        // Only an admin or the owner deletes.
        delete: role("admin"),
      }),
    }),
  },
});

/**
 * The same table as a device holds it. Procedure bodies read and write through this one, on a
 * device's SQLite and on the server's Postgres alike.
 */
const notes = sqliteReplica(schema.tables.notes);

/** The organization a call is about rides in its own input: `orgId` names the `org` partition. */
const inOrg = z.object({ orgId: z.string() });

/**
 * The name a member's grant states for them. Somebody with no grant has none, and the insert
 * rule refuses the note.
 */
const signature = z.object({ name: z.string() }).catch({ name: "" });

export const procedures = {
  notes: {
    list: procedure()
      .route({ method: "GET", path: "/api/orgs/{orgId}/notes", tags: ["Notes"] })
      .input(inOrg)
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    add: procedure()
      .route({ method: "POST", path: "/api/orgs/{orgId}/notes", tags: ["Notes"] })
      .input(inOrg.extend({ id: z.string(), body: z.string().trim().min(1) }))
      .handler(async ({ db, input, principal }) => {
        // the writer is whoever is acting: this device's member, or the member who called the route
        await db.insert(notes).values({
          id: input.id,
          body: input.body,
          authorId: principal?.account ?? "",
          authorName: signature.parse(principal?.claims).name,
        });
      }),
    remove: procedure()
      .route({ method: "DELETE", path: "/api/orgs/{orgId}/notes/{id}", tags: ["Notes"] })
      .input(inOrg.extend({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
  },
};
