import type { SQL } from "bun";

import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { z } from "zod";

/**
 * The app the drills run: notes in organizations, on Postgres. Who somebody is comes in a header
 * and what they belong to is a table, so every process of the server reads the same answer.
 */
export const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});

export const organization = partition("organization", { roles: ranked("admin", "member") });

export const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user, row, and, eq: same }) => ({
        read: user.role("member"),
        insert: and(user.role("member"), same(row.authorId, user.id)),
        update: same(row.authorId, user.id),
        delete: user.role("admin"),
      }),
    },
  },
});

const { query, mutation } = schema;

export const procedures = {
  notes: {
    list: query
      .partition(organization)
      .http({ method: "GET", path: "/organizations/{organizationId}/notes" })
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string() }))
      .output(z.object({ id: z.string() }))
      .http({ method: "POST", path: "/organizations/{organizationId}/notes" })
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({ id: input.id, body: input.body, authorId: user.id });
        return { id: input.id };
      }),
    /** A handler that waits for something else, with its transaction open: a slow payment service. */
    addSlowly: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string(), seconds: z.coerce.number() }))
      .output(z.object({ id: z.string() }))
      .http({ method: "POST", path: "/organizations/{organizationId}/slow-notes" })
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({ id: input.id, body: input.body, authorId: user.id });
        await new Promise((resolve) => setTimeout(resolve, input.seconds * 1000));
        return { id: input.id };
      }),
    remove: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
    /** Which process ran it: the body runs where sync does, whoever is asked. */
    ranBy: mutation
      .partition(organization)
      .input(z.object({ name: z.string() }))
      .output(z.object({ pid: z.number(), user: z.string() }))
      .errors({ Taken: { message: "that name is taken" } })
      .server(),
  },
};

export const LAYOUT = [
  'CREATE TABLE notes (id text PRIMARY KEY, "organizationId" text NOT NULL, body text NOT NULL, "authorId" text NOT NULL)',
  "CREATE TABLE members (user_id text, organization_id text, role text NOT NULL, PRIMARY KEY (user_id, organization_id))",
];

const nameOf = z.object({ id: z.string(), name: z.string() });

/** The app's own sign-in: a header names the user, and `members` says what they belong to. */
export const signIn = (sql: SQL) => ({
  user: (request: Request) => {
    const said = request.headers.get("authorization")?.replace(/^Bearer /, "");
    return said === undefined ? undefined : nameOf.parse({ id: said, name: said });
  },
  memberships: async (user: { readonly id: string }) => {
    const rows: { organization_id: string; role: "admin" | "member" }[] =
      await sql`SELECT organization_id, role FROM members WHERE user_id = ${user.id}`;
    return rows.map((row) => organization.membership(row.organization_id, row.role));
  },
});
