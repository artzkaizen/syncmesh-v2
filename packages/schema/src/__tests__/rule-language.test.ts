import type { CellValue, ColumnName } from "@syncmesh/kernel";
import type { PolicyContext, PolicyNode } from "@syncmesh/policy";

import { evaluate } from "@syncmesh/policy";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";
import { boolean, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { z } from "zod";

import { partition, ranked, ruleWords, syncSchema } from "../index.js";

const invoices = pgTable("invoices", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  title: text().notNull(),
  status: text().$type<"draft" | "approved">().notNull(),
  createdBy: text().notNull(),
  note: text(),
  net: integer().notNull(),
  tax: integer().notNull(),
  total: integer().notNull(),
  tags: jsonb().$type<string[]>(),
  paid: boolean(),
  issuedAt: timestamp({ withTimezone: true }).notNull(),
});
const organization = partition("organization", { roles: ranked("owner", "member") });

const schema = syncSchema({
  user: z.object({ name: z.string(), projects: z.array(z.string()) }),
  tables: {
    invoices: {
      table: invoices,
      partition: organization,
      abilities: ["approve"],
      formerly: "bills",
      allow: ({
        user,
        row,
        next,
        granted,
        can,
        and,
        or,
        eq,
        ne,
        unchanged,
        moves,
        at,
        add,
        lte,
      }) => ({
        read: granted,
        insert: and(granted, eq(row.status, "draft"), eq(row.createdBy, user.id)),
        update: and(
          granted,
          unchanged(row.createdBy),
          or(
            and(eq(row.status, "draft"), eq(row.createdBy, user.id), unchanged(row.status)),
            and(
              moves(row.status, { from: "draft", to: "approved" }),
              can.approve,
              ne(row.createdBy, user.id),
              eq(next.net, row.net),
            ),
          ),
        ),
        delete: and(granted, eq(row.status, "draft"), lte(at, add(row.issuedAt, { minutes: 15 }))),
      }),
      check: ({ row, and, eq, gte, lte, add, length, every, startsWith, when, isNull, always }) =>
        and(
          gte(row.net, 0),
          eq(row.total, add(row.net, row.tax)),
          lte(length(row.title), 12),
          when(
            isNull(row.tags),
            always,
            every(row.tags, (tag) => startsWith(tag, "#")),
          ),
        ),
    },
    // `write` covers three abilities
    lines: {
      table: pgTable("lines", { id: text().primaryKey(), organizationId: text().notNull() }),
      partition: organization,
      allow: ({ granted }) => ({ read: granted, write: granted }),
    },
  },
  actions: {
    exportReports: { partition: organization, allow: ({ granted }) => granted },
    inviteMember: {
      partition: organization,
      input: z.object({ role: z.string() }),
      allow: ({ granted, input, and, ne }) => and(granted, ne(input.role, "owner")),
    },
  },
});

const entry = (name: string) => schema.entries.find((found) => found.table.name === name);
type Cells = Readonly<Record<string, CellValue>>;
const cells = (values: Cells) =>
  new Map(
    // SAFETY: test fixture: each is a column of the table above
    Object.entries(values).map(([column, value]) => [column as ColumnName, value] as const),
  );

const asked = (rule: PolicyNode | undefined, account: string, more: Partial<PolicyContext>) =>
  rule !== undefined &&
  evaluate(rule, {
    grant: {
      account,
      claims: {
        "~abilities": ["invoices.update", "invoices.approve", "invoices.delete"],
      },
    },
    roles: organization.roles,
    ...more,
  });

const draft = {
  title: "Paint",
  status: "draft",
  createdBy: "ada",
  net: 100,
  tax: 19,
  total: 119,
  tags: null,
  issuedAt: 0,
};

describe("rules in the whole language", () => {
  test("an invoice moves on only at somebody else's hand, and only as it stands", () => {
    const update = entry("invoices")?.allow?.update;
    const row = cells(draft);
    const approve = { row, patch: cells({ status: "approved" }) };
    expect(asked(update, "bob", approve)).toBe(true);
    expect(asked(update, "ada", approve)).toBe(false);
    expect(asked(update, "bob", { row, patch: cells({ status: "approved", net: 1 }) })).toBe(false);
    expect(asked(update, "ada", { row, patch: cells({ title: "Walls" }) })).toBe(true);
    expect(asked(update, "ada", { row, patch: cells({ createdBy: "bob" }) })).toBe(false);
  });

  test("a moment moves by a length of time", () => {
    const remove = entry("invoices")?.allow?.delete;
    const at = (minutes: number) => ({
      row: cells(draft),
      at: Temporal.Duration.from({ minutes }).total("milliseconds"),
    });
    expect([asked(remove, "ada", at(15)), asked(remove, "ada", at(16))]).toEqual([true, false]);
  });

  test("a check reads the row as the write leaves it", () => {
    const check = entry("invoices")?.check;
    const written = (patch: Cells) => asked(check, "", { row: cells(draft), patch: cells(patch) });
    expect(written({ tax: 20, total: 120 })).toBe(true);
    expect(written({ tax: 20 })).toBe(false);
    expect(written({ title: "Thirteen chars" })).toBe(false);
    expect([written({ tags: ["#a"] }), written({ tags: ["#a", "b"] })]).toEqual([true, false]);
  });

  test("a refusal is in the words the rule was written in", () => {
    const { check, allow } = entry("invoices") ?? {};
    expect(check === undefined ? "" : ruleWords(check)).toBe(
      'and(gte(next.net, 0), eq(next.total, add(next.net, next.tax)), lte(length(next.title), 12), or(and(isNull(next.tags), always), and(not(isNull(next.tags)), every(next.tags, (item) => startsWith(item, "#")))))',
    );
    expect(allow?.insert === undefined ? "" : ruleWords(allow.insert)).toBe(
      'and(the ability invoices.insert, eq(row.status, "draft"), eq(row.createdBy, user.id))',
    );
  });
});

describe("abilities", () => {
  test("are derived from the tables and the actions", () => {
    expect(schema.abilities).toMatchObject({
      invoices: ["read", "insert", "update", "delete", "approve"],
      lines: ["read", "insert", "update", "delete"],
      actions: ["exportReports", "inviteMember"],
    });
    expect(schema.abilities.only({ lines: ["read"], invoices: ["approve"] })).toEqual([
      "lines.read",
      "invoices.approve",
    ]);
    expect(schema.abilities.all).toContain("actions.exportReports");
    expect(entry("lines")?.allow).toMatchObject({
      insert: { kind: "granted", ability: "lines.insert" },
      delete: { kind: "granted", ability: "lines.delete" },
    });
  });

  test("what an admin saved is read against the schema, old table names included", () => {
    expect(
      schema.parseAbilities({ invoices: ["read"], actions: ["exportReports"] }).unwrap(),
    ).toEqual(["invoices.read", "actions.exportReports"]);
    expect(schema.parseAbilities(["bills.approve"]).unwrap()).toEqual(["invoices.approve"]);
    const refused = schema.parseAbilities({ notes: ["read"], lines: ["approve"] });
    expect(refused.isErr() && refused.error.names).toEqual(["notes.read", "lines.approve"]);
    expect(schema.parseAbilities("everything").isErr()).toBe(true);
  });

  test("published rules are read against the schema too", () => {
    const rules = { lines: { $default: { kind: "deny" } } };
    expect(schema.parseRules(rules).unwrap()).toMatchObject(rules);
    expect(schema.parseRules({ notes: { $default: { kind: "deny" } } }).isErr()).toBe(true);
  });

  test("an action's rule reads what the caller passed", () => {
    const { rule } = schema.actions.inviteMember;
    const as = (role: string) =>
      evaluate(rule, {
        grant: {
          account: "ada",
          claims: { "~abilities": ["actions.inviteMember"] },
        },
        roles: organization.roles,
        input: { role },
      });
    expect([as("member"), as("owner")]).toEqual([true, false]);
  });
});

describe("definition mistakes", () => {
  const table = { table: invoices, partition: organization } as const;

  test("a handle where it does not exist is a type error", () => {
    syncSchema({
      tables: {
        invoices: {
          ...table,
          hides: "queries",
          // @ts-expect-error -- `next` is there in an update alone
          allow: ({ next, eq, never }) => ({ read: eq(next.net, 1), write: never }),
        },
      },
    });
    syncSchema({
      tables: {
        invoices: {
          ...table,
          hides: "queries",
          // @ts-expect-error -- a read rule also runs as SQL, which has no arithmetic in it
          allow: ({ row, add, eq, never }) => ({ read: eq(add(row.net, 1), 1), write: never }),
        },
      },
    });
    syncSchema({
      tables: {
        invoices: {
          ...table,
          hides: "queries",
          allow: ({ row, eq, never }) => ({
            // @ts-expect-error -- a text beside a number
            read: eq(row.net, "1"),
            write: never,
          }),
        },
      },
    });
  });

  test("a rule too large, a repeated ability and a name still in use stop the start", () => {
    const allow = () => ({ read: { kind: "deny" }, write: { kind: "deny" } }) as const;
    const many = Array.from({ length: 300 }, () => ({ kind: "allow" }) as const);
    // SAFETY: each is a declaration the types refuse, written past them to meet the check behind
    const start = (more: { readonly [part: string]: CellValue | (() => object) }) => () =>
      syncSchema({ tables: { invoices: { ...table, allow, ...more } } } as never);
    expect(start({ check: () => ({ kind: "all", of: many }) })).toThrow(/at most 256/);
    expect(start({ abilities: ["read"] })).toThrow(/one every table has/);
    expect(start({ formerly: "invoices" })).toThrow(/still a table/);
  });
});
