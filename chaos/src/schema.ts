import type { OpLog } from "@syncmesh/docs/testing";

import {
  drizzleTable,
  ladder,
  partition,
  syncSchema,
  t,
  type DocumentAdapter,
} from "@syncmesh/schema";
import { blob, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * One table, one partition, one rule.
 *
 * Deliberately the smallest schema that still has a policy: a rule that reads the row it lands on
 * is what makes admission depend on delivery, and admission depending on delivery is the whole
 * question. Anything more would only make a failing run harder to read.
 *
 * Under the `docs` switch there is a second table, `page`, with a document column every member
 * of the workspace may edit: several devices write into one document while links fail.
 */

export const WORKSPACE = "workspace:chaos";
export const NOTE = "note";
export const PAGE = "page";
export const CONTENT = "content";

const workspace = partition("workspace", { roles: ladder("admin", "member") });

const pages = sqliteTable(PAGE, { id: text().primaryKey(), content: blob({ mode: "buffer" }) });

/**
 * The schema of a `docs` run: the table with a document column beside the one every run has,
 * which is written out again here because a table's rule is typed by the call it is written in.
 */
const withPages = () =>
  syncSchema({
    tables: {
      note: {
        columns: {
          id: t.text().primaryKey(),
          title: t.text(),
          ownerId: t.text(),
          at: t.integer(),
        },
        partition: workspace,
        allow: ({ owner, role, any }) => ({
          $default: any(owner("ownerId"), role("admin")),
          read: role("member"),
        }),
      },
      page: drizzleTable(pages, {
        partition: workspace,
        merge: { content: { id: "oplog@1" } satisfies DocumentAdapter<OpLog> },
        allow: ({ role }) => ({ $default: role("member") }),
      }),
    },
  });

const plain = () =>
  syncSchema({
    tables: {
      note: {
        columns: {
          id: t.text().primaryKey(),
          title: t.text(),
          ownerId: t.text(),
          at: t.integer(),
        },
        partition: workspace,
        // a row belongs to the account that made it; everyone in the workspace can read it
        allow: ({ owner, role, any }) => ({
          $default: any(owner("ownerId"), role("admin")),
          read: role("member"),
        }),
      },
    },
  });

/** The run's schema; with `docs`, {@link withPages}. Both have the `note` table a run always had. */
export const chaosSchema = (docs = false): ReturnType<typeof plain> =>
  docs ? withPages() : plain();
