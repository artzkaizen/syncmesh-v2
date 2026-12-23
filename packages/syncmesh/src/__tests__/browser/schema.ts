import type { OpLog } from "@syncmesh/docs/testing";
import type { DocumentAdapter } from "@syncmesh/schema";
import type { FileRef } from "syncmesh";

import { blob, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { fileRef, partition, ranked, syncSchema } from "syncmesh";
import { z } from "zod";

/** A page: a row, a file it may name, and a document several people edit at once. */
export const pages = sqliteTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  title: text().notNull(),
  content: blob({ mode: "buffer" }),
});

/** Something somebody attached: a row that names a file. */
export const attachments = sqliteTable("attachments", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  file: text({ mode: "json" }).$type<FileRef>(),
});

export const organization = partition("organization", { roles: ranked("admin", "member") });

/** The repository's own conformance adapter: a document that is a list of appended strings. */
const OPLOG = { id: "oplog@1" } satisfies DocumentAdapter<OpLog>;

export const schema = syncSchema({
  tables: {
    pages: {
      table: pages,
      partition: organization,
      merge: { content: OPLOG },
      allow: ({ user }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("admin"),
      }),
    },
    attachments: {
      table: attachments,
      partition: organization,
      files: { file: {} },
      allow: ({ user }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("member"),
      }),
    },
  },
  // the shape of plan/api-redesign.md 5.8: a Standard Schema for the value, a duration for how long it lasts
  presence: {
    cursor: {
      partition: organization,
      value: z.object({ x: z.number(), y: z.number() }),
      ttl: { seconds: 20 },
    },
  },
});

const { query, mutation } = schema;

export const procedures = {
  pages: {
    list: query
      .partition(organization)
      .handler(({ db }) => db.select({ id: pages.id }).from(pages).orderBy(pages.id)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), title: z.string() }))
      .handler(async ({ db, input }) => {
        await db.insert(pages).values({ id: input.id, title: input.title });
      }),
  },
  attachments: {
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), file: fileRef() }))
      .handler(async ({ db, input }) => {
        await db.insert(attachments).values({ id: input.id, file: input.file });
      }),
  },
};

export const DOC = { table: "pages", key: "p1", column: "content" };
