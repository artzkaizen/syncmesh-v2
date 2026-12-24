import { describe, expect, test } from "bun:test";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  deviceOnly,
  drizzleTable,
  everyone,
  partition,
  personal,
  ranked,
  ruleWords,
  syncSchema,
  unranked,
} from "../index.js";

const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
  authorName: text().notNull(),
  teamId: text(),
  stars: integer().notNull(),
});
const countries = pgTable("countries", { id: text().primaryKey(), name: text().notNull() });
const drafts = pgTable("drafts", { id: text().primaryKey(), body: text().notNull() });
const settings = pgTable("settings", {
  id: text().primaryKey(),
  userId: text().notNull(),
  theme: text().notNull(),
});
const audits = pgTable("audits", {
  id: text().primaryKey(),
  bureauId: text().notNull(),
  line: text().notNull(),
});

const organization = partition("organization", { roles: ranked("owner", "admin", "member") });
const bureau = partition("bureau", { roles: unranked("auditor", "billing") });

const user = z.object({ name: z.string(), teams: z.array(z.string()) });

const schema = syncSchema({
  user,
  version: 3,
  tables: {
    notes: {
      table: notes,
      partition: organization,
      merge: { stars: "max" },
      allow: ({ user, row, and, or, not, eq, gt, inArray, changesOnly, never }) => ({
        read: user.role("member"),
        insert: and(user.role("member"), eq(row.authorId, user.id), eq(row.authorName, user.name)),
        update: or(
          and(eq(row.authorId, user.id), changesOnly(row.body, row.stars)),
          and(inArray(row.teamId, user.teams), gt(row.stars, 3), not(eq(row.body, "locked"))),
        ),
        delete: never,
      }),
      fields: ({ user }) => ({ authorName: user.role("admin") }),
    },
    audits: {
      table: audits,
      partition: bureau,
      allow: ({ user, always }) => ({ read: always, write: user.role("auditor") }),
    },
    countries: { table: countries, partition: everyone },
    settings: { table: settings, partition: personal, retired: true },
    drafts: { table: drafts, partition: deviceOnly },
  },
});

const entry = (name: string) => schema.entries.find((found) => found.table.name === name);

describe("a schema declared with { table, partition, allow }", () => {
  test("the rule handles build the rule data the engine already evaluates", () => {
    expect(entry("notes")?.allow).toEqual({
      $default: { kind: "deny" },
      read: { kind: "role", role: "member" },
      insert: {
        kind: "all",
        of: [
          { kind: "role", role: "member" },
          { kind: "owner", column: "authorId" },
          { kind: "claimEquals", claim: "name", column: "authorName" },
        ],
      },
      update: {
        kind: "any",
        of: [
          {
            kind: "all",
            of: [
              { kind: "owner", column: "authorId" },
              { kind: "patchOnly", columns: ["body", "stars"] },
            ],
          },
          {
            kind: "all",
            of: [
              { kind: "claimHas", claim: "teams", column: "teamId" },
              {
                kind: "is",
                op: "gt",
                left: { of: "row", column: "stars" },
                right: { of: "const", value: 3 },
              },
              { kind: "not", of: { kind: "rowIs", where: { body: "locked" } } },
            ],
          },
        ],
      },
      delete: { kind: "deny" },
    });
    expect(entry("notes")?.fields).toEqual({ authorName: { kind: "role", role: "admin" } });
  });

  test("a rule reads back in the words it was written in", () => {
    const rules = entry("notes")?.allow;
    expect(rules?.insert === undefined ? "" : ruleWords(rules.insert)).toBe(
      'and(user.role("member"), eq(row.authorId, user.id), eq(row.authorName, user.name))',
    );
    expect(rules?.update === undefined ? "" : ruleWords(rules.update)).toBe(
      'or(and(eq(row.authorId, user.id), changesOnly(row.body, row.stars)), and(inArray(row.teamId, user.teams), gt(row.stars, 3), not(eq(row.body, "locked"))))',
    );
    expect(ruleWords({ kind: "isIn", column: "status", values: ["open", "done"] })).toBe(
      'inArray(row.status, ["open", "done"])',
    );
    expect([ruleWords({ kind: "allow" }), ruleWords({ kind: "deny" })]).toEqual([
      "always",
      "never",
    ]);
  });

  test("`write` covers insert, update and delete, and nothing unnamed is allowed", () => {
    expect(entry("audits")?.allow).toEqual({
      $default: { kind: "deny" },
      read: { kind: "allow" },
      write: { kind: "role", role: "auditor" },
    });
  });

  test("the partitions, the roles, the merge rule, the version and the user schema are the schema's", () => {
    expect(schema.kinds).toEqual(["organization", "bureau"]);
    expect(schema.kindRoles("organization")).toEqual({
      names: ["owner", "admin", "member"],
      ordered: true,
    });
    expect(schema.kindRoles("bureau").ordered).toBe(false);
    expect(entry("countries")?.partition).toBe("global");
    expect(entry("settings")).toMatchObject({ partition: "user", retired: true });
    expect(entry("drafts")?.partition).toBe("local");
    expect(
      schema.merge.get(schema.tables.notes.name)?.get(schema.tables.notes.columnNames.stars),
    ).toBe("max");
    expect(Number(schema.schemaVersion)).toBe(3);
    expect(schema.user).toBe(user);
  });

  test("a table the server filters is in `everyone`; a window is served", () => {
    const filtered = syncSchema({
      tables: {
        countries: { table: countries, partition: everyone, visibility: "server" },
        drafts: { table: drafts, partition: everyone, window: true },
      },
    });
    expect(filtered.entries.map((found) => [found.visibility, found.sync])).toEqual([
      ["authority", undefined],
      ["partition", "window"],
    ]);
    expect(() =>
      syncSchema({
        tables: { drafts: { table: drafts, partition: personal, visibility: "server" } },
      }),
    ).toThrow('visibility "server" is for a declared partition');
  });

  test("a read rule that reads the row says whether it is a wall", () => {
    const table = { table: notes, partition: organization } as const;
    const theirs = () =>
      syncSchema({
        tables: {
          notes: {
            ...table,
            allow: ({ user: who, row, eq }) => ({
              read: eq(row.authorId, who.id),
              write: who.role("member"),
            }),
          },
        },
      });
    expect(theirs).toThrow("still puts them on every device");
    const [hidden] = syncSchema({
      tables: {
        notes: {
          ...table,
          hides: "queries",
          allow: ({ user: who, row, eq }) => ({
            read: eq(row.authorId, who.id),
            write: who.role("member"),
          }),
        },
      },
    }).entries;
    expect(hidden?.visibility).toBe("partition");
    const [walled] = syncSchema({
      tables: {
        notes: {
          ...table,
          writes: "server",
          visibility: "server",
          allow: ({ user: who, row, eq }) => ({ read: eq(row.authorId, who.id) }),
        },
      },
    }).entries;
    expect(walled).toMatchObject({ visibility: "authority", partition: "organization" });
  });

  test("a rule is typed by its own table, its own partition and the user schema", () => {
    void (() =>
      syncSchema({
        user,
        tables: {
          notes: {
            table: notes,
            partition: organization,
            allow: ({ user, row, eq, gt }) => ({
              // @ts-expect-error `auditor` is a role of another partition
              read: user.role("auditor"),
              // @ts-expect-error the notes table has no such column
              insert: eq(row.writer, user.id),
              // @ts-expect-error a text column is not compared to a number
              update: gt(row.body, 3),
              // @ts-expect-error the user schema declares no `email`
              delete: eq(row.authorName, user.email),
            }),
          },
          audits: {
            table: audits,
            partition: bureau,
            allow: ({ user, row, inArray, changesOnly }) => ({
              // @ts-expect-error `teams` is a list, and `name` is not
              read: inArray(row.line, user.name),
              // @ts-expect-error `body` is a column of another table
              write: changesOnly(row.body),
            }),
          },
        },
      }));
    void (() =>
      syncSchema({
        tables: {
          notes: {
            table: notes,
            partition: organization,
            // @ts-expect-error every operation is named: `update` and `delete` are missing
            allow: ({ user }) => ({ read: user.role("member"), insert: user.role("member") }),
          },
          // @ts-expect-error a table in a declared partition needs its rules
          audits: { table: audits, partition: bureau },
          countries: {
            table: countries,
            partition: everyone,
            // @ts-expect-error what `everyone` is *is* its rule
            allow: ({ always }) => ({ read: always, write: always }),
          },
        },
      }));
    expect(true).toBe(true);
  });
});

describe("the partition's column is the app's", () => {
  const named = pgTable("named", {
    id: text().primaryKey(),
    org: text("org_id").notNull(),
    authorId: text("author_id").notNull(),
    body: text().notNull(),
  });
  const member = { read: { kind: "role", role: "member" } } as const;

  test("`<partition>Id` holds the id: it is stored by its database name and is no column of the schema", () => {
    expect(Object.keys(schema.tables.notes.columns)).toEqual([
      "id",
      "body",
      "authorId",
      "authorName",
      "teamId",
      "stars",
    ]);
    expect(schema.tables.notes.partitionColumn).toEqual({
      kind: "organization",
      name: "organizationId",
    });
    expect(schema.tables.audits.partitionColumn).toEqual({ kind: "bureau", name: "bureauId" });
    // `personal` is `user` on the wire, and its tables keep the user's id
    expect(schema.tables.settings.partitionColumn).toEqual({ kind: "user", name: "userId" });
    // one instance, so no id to keep
    expect(schema.tables.countries.partitionColumn).toBe(false);
    expect(schema.tables.drafts.partitionColumn).toBe(false);
    // every column is stored under its key, so there is nothing to rename
    expect(schema.tables.notes.databaseNames).toBeUndefined();
  });

  test("`.column(…)` names another column, and columns keep the database names Drizzle gives them", () => {
    const placed = syncSchema({
      tables: {
        named: {
          table: named,
          partition: organization.column(named.org),
          allow: ({ user, row, and, eq }) => ({
            read: user.role("member"),
            write: and(user.role("member"), eq(row.authorId, user.id)),
          }),
        },
      },
    });
    const [held] = placed.entries;
    // the same partition as every other table of `organization`, and the rule in the column's own name
    expect(held?.partition).toBe("organization");
    expect(held?.allow).toMatchObject({
      ...member,
      write: {
        kind: "all",
        of: [
          { kind: "role", role: "member" },
          { kind: "owner", column: "authorId" },
        ],
      },
    });
    expect(Object.keys(placed.tables.named.columns)).toEqual(["id", "authorId", "body"]);
    expect(placed.tables.named.partitionColumn).toEqual({ kind: "organization", name: "org_id" });
    expect(placed.tables.named.databaseNames).toEqual({ authorId: "author_id" });
  });

  test("a table with no column for its partition is refused, by name", () => {
    const bare = pgTable("bare", { id: text().primaryKey(), body: text().notNull() });
    const allow = () => ({ read: member.read, write: member.read });
    expect(() =>
      syncSchema({ tables: { bare: { table: bare, partition: organization, allow } } }),
    ).toThrow(
      'bare: a table in the partition "organization" keeps that partition\'s id in a column named organizationId, and this table has none',
    );
    expect(() => syncSchema({ tables: { bare: { table: bare, partition: personal } } })).toThrow(
      "bare: a table in `personal` keeps its user's id in a column named userId",
    );
    expect(() =>
      syncSchema({
        tables: { bare: { table: bare, partition: organization.column(named.org), allow } },
      }),
    ).toThrow("bare: organization.column(…) names a column of another table");
  });

  test("the column holds text and is not the key", () => {
    const counted = pgTable("counted", {
      id: text().primaryKey(),
      organizationId: integer().notNull(),
    });
    const keyed = pgTable("keyed", { organizationId: text().primaryKey() });
    const allow = () => ({ read: member.read, write: member.read });
    expect(() =>
      syncSchema({ tables: { counted: { table: counted, partition: organization, allow } } }),
    ).toThrow("the column that holds the partition's id is text or uuid, not integer");
    expect(() =>
      syncSchema({ tables: { keyed: { table: keyed, partition: organization, allow } } }),
    ).toThrow("the primary key cannot also hold the partition's id");
  });

  test("no rule reads the column: the types refuse `<partition>Id`, and `.column(…)` refuses at load", () => {
    void (() =>
      syncSchema({
        tables: {
          notes: {
            table: notes,
            partition: organization,
            allow: ({ user, row, eq }) => ({
              read: user.role("member"),
              // @ts-expect-error the partition's column is filled by syncmesh and is no column of a rule
              write: eq(row.organizationId, "acme"),
            }),
          },
        },
      }));
    expect(() =>
      syncSchema({
        tables: {
          named: {
            table: named,
            partition: organization.column(named.org),
            allow: ({ user, row, eq }) => ({
              read: user.role("member"),
              write: eq(row.org, "acme"),
            }),
          },
        },
      }),
    ).toThrow("named: row.org holds the partition's id, which no rule reads");
  });

  test("a table declared the earlier way keeps the hidden column, and its keys as names", () => {
    const earlier = syncSchema({
      tables: {
        named: drizzleTable(named, {
          partition: organization,
          allow: ({ role }) => ({ $default: role("member") }),
        }),
      },
    });
    expect(earlier.tables.named.partitionColumn).toBeUndefined();
    expect(earlier.tables.named.databaseNames).toBeUndefined();
    expect(Object.keys(earlier.tables.named.columns)).toEqual(["id", "org", "authorId", "body"]);
  });

  test("a presence topic is a Standard Schema and a duration, or columns and milliseconds as before", () => {
    const organization = partition("organization", { roles: ranked("admin", "member") });
    const cursor = z.object({ x: z.number(), y: z.number() });
    const declared = syncSchema({
      tables: {},
      presence: {
        cursor: { partition: organization, value: cursor, ttl: { seconds: 3 } },
        typing: { partition: organization, value: z.object({ on: z.boolean() }) },
      },
    });
    expect(declared.presence).toEqual([
      {
        name: "cursor",
        partition: "organization",
        partitionPath: ["organization"],
        columns: {},
        check: cursor,
        ttlMs: 3000,
      },
      {
        name: "typing",
        partition: "organization",
        partitionPath: ["organization"],
        columns: {},
        check: expect.anything(),
        ttlMs: 10_000,
      },
    ]);
    // a kind only presence names is still a kind the schema declares
    expect(declared.kinds).toContain("organization");
    // the type a client's topic takes is what the schema hands back
    const value: (typeof declared)["presenceOf"]["cursor"] extends typeof cursor ? true : false =
      true;
    expect(value).toBe(true);
  });
});
