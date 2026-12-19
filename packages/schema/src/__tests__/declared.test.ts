import { describe, expect, test } from "bun:test";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  deviceOnly,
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
  body: text().notNull(),
  authorId: text().notNull(),
  authorName: text().notNull(),
  teamId: text(),
  stars: integer().notNull(),
});
const countries = pgTable("countries", { id: text().primaryKey(), name: text().notNull() });
const drafts = pgTable("drafts", { id: text().primaryKey(), body: text().notNull() });
const settings = pgTable("settings", { id: text().primaryKey(), theme: text().notNull() });
const audits = pgTable("audits", { id: text().primaryKey(), line: text().notNull() });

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
              { kind: "compare", column: "stars", op: "gt", value: 3 },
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
    ).toThrow('visibility "server" is for a table in the partition `everyone`');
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
