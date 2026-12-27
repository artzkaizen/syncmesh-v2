import type { PartitionKey } from "@syncmesh/kernel";
import type { SQL } from "drizzle-orm";

import { drizzleTable, partition, ranked, syncSchema } from "@syncmesh/schema";
import { describe, expect, test } from "bun:test";
import { and, eq, getColumns, getTableName, gt, inArray, sql } from "drizzle-orm";
import { alias, boolean, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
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
  /** The device's own declaration of the same table: what a twin is read as. */
  const held = sqliteTable("notes", { id: sqliteText().primaryKey() });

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

  test("an alias of the table is a table of its own on the device, under the alias's name", () => {
    const earlier = alias(notes, "earlier");
    const on = and(eq(earlier.authorId, notes.authorId), eq(earlier.pinned, true));
    // SAFETY: the twins are the tables as the device holds them, and the fragment a join's condition
    const query = device
      .select({ id: (local(notes) as typeof held).id, earlier: (local(earlier) as typeof held).id })
      .from(local(notes) as SQLiteTable)
      .innerJoin(local(earlier) as SQLiteTable, local(on) as never)
      .toSQL();
    expect(query.sql).toBe(
      'select "notes"."id", "earlier"."id" from "notes" inner join "notes" "earlier" on (("earlier"."author_id" = "notes"."author_id") and ("earlier"."pinned" = ?))',
    );
    // the alias's column encodes as the table's own does
    expect(query.params).toEqual([1]);
    // one twin for one alias, however many times Drizzle is asked for it
    expect(local(alias(notes, "earlier"))).toBe(local(earlier));
    expect(local(alias(notes, "other"))).not.toBe(local(earlier));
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

  test("raw SQL that could read a table the handle never saw is refused", () => {
    const db = handed(ACME);
    const refused = "raw SQL names its tables as text";
    // a fragment where a table stands, whatever it says
    expect(() => db.select().from(sql`notes`)).toThrow(refused);
    expect(() =>
      db
        .select()
        .from(notes)
        .innerJoin(sql`_device`, sql`true`),
    ).toThrow(refused);
    expect(() => db.$count(sql`notes`)).toThrow(refused);
    // a fragment that selects by itself: in what is selected, in a filter, in a write
    expect(() => db.select({ n: sql<number>`(select count(*) from notes)` })).toThrow(refused);
    expect(() =>
      db
        .select()
        .from(notes)
        .where(sql`${notes.id} in (SELECT id FROM notes)`),
    ).toThrow(refused);
    expect(() =>
      db.update(notes).set({ authorId: sql`(select author_id from notes limit 1)` }),
    ).toThrow(refused);
    expect(() => db.$with("every", { id: sql<string>`id` }).as(sql`select * from notes`)).toThrow(
      refused,
    );
    // the same, where Drizzle takes a function, an aliased fragment, or a builder of its own
    const from = () => db.select().from(notes);
    expect(() => from().where(() => sql`${notes.id} in (select id from secrets)`)).toThrow(refused);
    expect(() => from().orderBy(() => sql`(select 1 from secrets)`)).toThrow(refused);
    expect(() => from().groupBy(() => [sql`(select 1 from secrets)`])).toThrow(refused);
    // SAFETY: the mistake under test: a fragment standing as a source, which the types refuse too
    const aliased = sql`secrets`.as("n") as never;
    expect(() => db.select().from(aliased)).toThrow(refused);
    expect(() => from().leftJoin(aliased, sql`true`)).toThrow(refused);
    expect(() =>
      db.$with("e").as((qb) => qb.select({ id: sql<string>`id` }).from(sql`notes`)),
    ).toThrow(refused);
    expect(() =>
      from().where(sql`exists ${db.select().from(notes)} or ${notes.id} in secrets`),
    ).toThrow(refused);
    // no word list of what to refuse: a table read with no `select`, a function handed SQL as text
    expect(() => from().where(sql`${notes.id} in (table other_ids)`)).toThrow(refused);
    expect(() =>
      db.select({ x: sql`query_to_xml(${"select * from notes"}, true, false, '')` }),
    ).toThrow(refused);
    expect(() => from().where(sql`${notes.id} in 'secrets'`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} in ${sql.raw("last")}`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} in ${sql.identifier("secrets")}`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} = main.secrets.key`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} = 'a' -- ' or 1 = 1`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} = '\\'' or 1 = 1`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} = $1`)).toThrow(refused);
    expect(() => from().where(sql`${notes.id} = ?`)).toThrow(refused);
    expect(() => from().where(sql`'secrets'::regclass is not null`)).toThrow(refused);
    expect(() => db.delete(notes).where(sql`${notes.id} in (select id from secrets)`)).toThrow(
      refused,
    );
    // a whole statement is no expression, by whichever verb the type left out it is run
    // SAFETY: Drizzle's own verbs for raw statements, which a body's `db` type does not carry
    const untyped: Readonly<Record<"run" | "all" | "get" | "values", (raw: SQL) => object>> =
      db as never;
    expect(() => untyped.run(sql`delete from secrets`)).toThrow(refused);
    expect(() => untyped.all(sql`select * from secrets`)).toThrow(refused);
    expect(() => untyped.get(sql`pragma table_info(${"secrets"})`)).toThrow(refused);
    expect(() => untyped.values(sql`with s as (select 1) select * from s`)).toThrow(refused);
    // quoted text is data, whatever it says
    const literal = from()
      .where(
        and(
          sql`${notes.authorId} = 'multi-select'`,
          sql`case when ${notes.pinned} then 'select' else 'from secrets; drop table x' end <> ''`,
          sql`${notes.authorId} <> 'it''s a select'`,
        ),
      )
      .toSQL();
    expect(literal.sql).toContain("'multi-select'");
    // and so are the expressions an app writes: casts, functions of their arguments, an upsert's row
    const written = db
      .select({
        shouted: sql<string>`upper(${notes.authorId}) || ' (' || length(${notes.id}) || ')'`,
        day: sql<string>`cast(${notes.writtenAt} as text)`,
        recent: sql<boolean>`${notes.writtenAt} > now() - interval '7 days'`,
        size: sql<number>`coalesce(json_array_length(${notes.meta}), 0) + 1.5`,
        total: sql<number>`count(*)`,
      })
      .from(notes)
      .where(sql`${notes.id} in ${["n1", "n2"]} and ${notes.pinned} is not null`)
      .orderBy(sql`${notes.writtenAt} desc nulls last`)
      .toSQL();
    expect(written.sql).toContain("nulls last");
    const upserted = db
      .insert(notes)
      .values(row)
      .onConflictDoUpdate({ target: notes.id, set: { authorId: sql`excluded.author_id` } })
      .toSQL();
    expect(upserted.sql).toContain("excluded.author_id");
    // what names no table is Drizzle's as it was: an expression, a bound value, a count, a subquery
    const earlier = db.select({ id: notes.id }).from(notes).as("earlier");
    const built = db
      .select({ id: notes.id, shouted: sql<string>`upper(${notes.authorId})`, n: db.$count(notes) })
      .from(notes)
      .innerJoin(earlier, eq(earlier.id, notes.id))
      .where(and(sql`${notes.authorId} <> ${"select"}`, inArray(notes.id, ["n1"])))
      .toSQL();
    expect(built.sql).toContain('upper("notes"."author_id")');
    expect(built.params).toContain("select");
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
