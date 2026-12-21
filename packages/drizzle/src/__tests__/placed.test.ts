import type { PartitionKey } from "@syncmesh/kernel";

import { drizzleTable, partition, ranked, syncSchema } from "@syncmesh/schema";
import { describe, expect, test } from "bun:test";
import { and, eq, getColumns, getTableName, gt, inArray, sql } from "drizzle-orm";
import { boolean, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { SQLiteTable, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/sqlite-proxy";

import type { PostgresHandlerDb } from "../handler-db.js";

import { placement } from "../placed.js";
import { twins } from "../twin.js";

/**
 * A body written against the app's `pgTable` runs on a device's SQLite: each table and column
 * it names is turned into the one the device holds, and an insert is given its partition's id.
 */
const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text("organization_id").notNull(),
  authorId: text("author_id").notNull(),
  pinned: boolean().notNull(),
  writtenAt: timestamp("written_at", { withTimezone: true }).notNull(),
  meta: jsonb(),
});
const drafts = pgTable("drafts", { id: text().primaryKey() });
const organization = partition("organization", { roles: ranked("member") });
const allow = () => ({ read: { kind: "allow" }, write: { kind: "allow" } }) as const;
const schema = syncSchema({ tables: { notes: { table: notes, partition: organization, allow } } });
const tables = schema.entries.map((entry) => entry.table);

/** A SQLite Drizzle that sends nothing: what a statement would be is read from `toSQL()`. */
const device = drizzle(() => Promise.resolve({ rows: [] }));
// SAFETY: test fixture partitions in the documented kind:id form
const ACME = "organization:acme" as PartitionKey;
const AT = new Date(1_700_000_000_000);

describe("a pgTable as a device's SQLite holds it", () => {
  const local = twins(tables);

  test("the table keeps its keys and database names, in SQLite's value forms", () => {
    const twin = local(notes);
    expect(twin).toBeInstanceOf(SQLiteTable);
    // SAFETY: asserted a table on the line above
    const held = twin as SQLiteTable;
    expect(getTableName(held)).toBe("notes");
    expect(Object.entries(getColumns(held)).map(([key, column]) => [key, column.name])).toEqual([
      ["id", "id"],
      ["organizationId", "organization_id"],
      ["authorId", "author_id"],
      ["pinned", "pinned"],
      ["writtenAt", "written_at"],
      ["meta", "meta"],
    ]);
    // the same table every time, so a query is the same query twice
    expect(local(notes)).toBe(twin);
  });

  test("a value bound against a column takes the SQLite column's form", () => {
    const where = and(
      eq(notes.pinned, true),
      gt(notes.writtenAt, AT),
      inArray(notes.authorId, ["ada", "bo"]),
      eq(notes.meta, { colour: "red" }),
    );
    // SAFETY: the twin is the table as the device holds it, and the translated fragment a filter
    const query = device
      .select()
      .from(local(notes) as SQLiteTable)
      .where(local(where) as never)
      .toSQL();
    expect(query.sql).toBe(
      'select "id", "organization_id", "author_id", "pinned", "written_at", "meta" from "notes" where (("notes"."pinned" = ?) and ("notes"."written_at" > ?) and ("notes"."author_id" in (?, ?)) and ("notes"."meta" = ?))',
    );
    expect(query.params).toEqual([1, AT.getTime(), "ada", "bo", '{"colour":"red"}']);
  });

  test("what names no declared Postgres table is handed back as it is", () => {
    const rooms = sqliteTable("rooms", { id: sqliteText().primaryKey() });
    const raw = sql`select 1`;
    const values = { id: "n1", meta: { colour: "red" }, writtenAt: AT };
    expect(local(rooms)).toBe(rooms);
    expect(local(drafts)).toBe(drafts);
    expect(local(raw)).toBe(raw);
    expect(local(values)).toBe(values);
    expect(local(eq(rooms.id, "r1"))).toMatchObject({});
  });
});

describe("a handle's db, for the app's own tables", () => {
  /** The handle's `db` as a body is handed it: typed for the `pgTable`, running on SQLite. */
  const handed = (partition: PartitionKey | undefined) => {
    const placed = placement({ schema, dialect: "sqlite", partition });
    // SAFETY: the handle runs the app's `pgTable` on SQLite; a body's type for it is the Postgres one
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- the two are unrelated to TypeScript: one database's Drizzle typed as the other's, which is what this handle makes true
    return (placed?.db(device) ?? device) as never as PostgresHandlerDb<
      readonly [typeof notes, "organizationId"]
    >;
  };
  const row = { id: "n1", authorId: "ada", pinned: true, writtenAt: AT };

  test("an insert is given the handle's partition, and one naming another is refused", () => {
    const db = handed(ACME);
    const filled = db.insert(notes).values(row).toSQL();
    expect(filled.sql).toBe(
      'insert into "notes" ("id", "organization_id", "author_id", "pinned", "written_at", "meta") values (?, ?, ?, ?, ?, null)',
    );
    expect(filled.params).toEqual(["n1", "acme", "ada", 1, AT.getTime()]);
    // every row of a list is filled; naming the same partition is naming no other
    const many = db
      .insert(notes)
      .values([row, { ...row, id: "n2", organizationId: "acme" }])
      .toSQL();
    expect(many.params).toEqual([
      "n1",
      "acme",
      "ada",
      1,
      AT.getTime(),
      "n2",
      "acme",
      "ada",
      1,
      AT.getTime(),
    ]);
    expect(() => db.insert(notes).values({ ...row, organizationId: "globex" })).toThrow(
      "an insert does not name another (globex)",
    );
  });

  test("a handle about no partition, or another kind of one, fills nothing", () => {
    const placed = { ...row, organizationId: "acme" };
    // SAFETY: test fixture partitions in the documented kind:id form
    const elsewhere = "workspace:w1" as PartitionKey;
    for (const partition of [undefined, elsewhere]) {
      const written = handed(partition).insert(notes).values(placed).toSQL();
      expect(written.params).toEqual(["n1", "acme", "ada", 1, AT.getTime()]);
    }
  });

  test("a schema declared the earlier way has Drizzle's own db, untouched", () => {
    const earlier = syncSchema({
      tables: {
        notes: drizzleTable(sqliteTable("notes", { id: sqliteText().primaryKey() }), {
          partition: organization,
          allow: ({ role }) => ({ $default: role("member") }),
        }),
      },
    });
    expect(placement({ schema: earlier, dialect: "sqlite", partition: ACME })).toBeUndefined();
    expect(placement({ schema: earlier, dialect: "postgres", partition: ACME })).toBeUndefined();
  });
});
