import type { PolicyNode } from "@syncmesh/policy";

import { evaluate, owner } from "@syncmesh/policy";
import { describe, expect, test } from "bun:test";

import type { Combinators } from "../bind.js";
import type { AnyColumn } from "../column.js";

import { combinators } from "../bind.js";
import { t } from "../column.js";
import { syncSchema } from "../manifest.js";
import { ladder, partition } from "../partition.js";
import { assertType, type Equal } from "./fixtures.js";

const org = partition("org", { roles: ladder("owner", "admin", "member") });
const shelf = partition("shelf", { roles: org.roles });
const schema = syncSchema({
  tables: {
    books: {
      columns: {
        id: t.uuid().primaryKey(),
        title: t.text(),
        rating: t.float(),
        createdBy: t.text(),
        entityId: t.text(),
      },
      partition: shelf,
      allow: ({ role, owner, claim, can, rowIs, patchOnly, any, all, not }) => ({
        $default: role("member"),
        update: any(owner("createdBy"), role("admin")),
        delete: all(role("admin"), not(rowIs({ rating: 5 })), patchOnly([])),
        read: claim("entities").has("entityId"),
        approve: can("books", "approve"),
      }),
    },
  },
});

describe("bound combinators", () => {
  test("produce the AST, as data, on the schema entry", () => {
    const books = schema.entries[0]?.allow;
    expect(books?.$default).toEqual({ kind: "role", role: "member" });
    expect(books?.update).toEqual({
      kind: "any",
      of: [
        { kind: "owner", column: "createdBy" },
        { kind: "role", role: "admin" },
      ],
    });
    expect(books?.read).toEqual({ kind: "claimHas", claim: "entities", column: "entityId" });
    expect(books?.approve).toEqual({
      kind: "claimIncludes",
      claim: "permissions.books",
      value: "approve",
    });
    expect(JSON.parse(JSON.stringify(books))).toEqual(books);
  });

  test("the AST evaluates with the kind's inherited ladder", () => {
    const update = schema.entries[0]?.allow?.update;
    if (update === undefined) throw new Error("fixture");
    const grant = { account: "acct_a", role: "member", claims: {} };
    const row = new Map([[schema.tables.books.columnNames.createdBy, "acct_a"]]);
    expect(evaluate(update, { grant, roles: schema.kindRoles("shelf"), row })).toBe(true);
    expect(
      evaluate(update, {
        grant: { ...grant, account: "acct_b" },
        roles: schema.kindRoles("shelf"),
        row,
      }),
    ).toBe(false);
  });

  test("a typo in a column or role is a compile error", () => {
    const rejected = () =>
      syncSchema({
        tables: {
          a: {
            columns: { id: t.uuid().primaryKey(), createdBy: t.text() },
            partition: org,
            allow: ({ owner, rowIs, patchOnly }) => ({
              // @ts-expect-error not a column of this table
              $default: owner("createdby"),
              // @ts-expect-error not a column
              delete: rowIs({ ratng: 5 }),
              // @ts-expect-error not a column
              approve: patchOnly(["nope"]),
            }),
          },
        },
      });
    expect(rejected).toBeInstanceOf(Function);
  });
});

/**
 * Named rules by convention (E06, U10): a rule reused across tables is a plain function of the
 * combinators it needs, typed by the columns and roles it reads. No feature: `Combinators` takes
 * any table that has those columns and roles, so the rule composes inside each table's `allow`
 * like an inline one, and a table without them does not compile.
 */
const isOwner = ({ owner }: Combinators<{ createdBy: AnyColumn }, never>) => owner("createdBy");
const isAdmin = ({ role }: Combinators<Record<never, AnyColumn>, "admin">) => role("admin");
const canEdit = (c: Combinators<{ createdBy: AnyColumn }, "admin">) =>
  c.any(isOwner(c), isAdmin(c));

describe("named rules", () => {
  const named = syncSchema({
    tables: {
      books: {
        columns: { id: t.uuid().primaryKey(), title: t.text(), createdBy: t.text() },
        partition: org,
        allow: (c) => ({ $default: c.role("member"), update: canEdit(c), delete: isOwner(c) }),
      },
      reviews: {
        columns: { id: t.uuid().primaryKey(), stars: t.integer(), createdBy: t.text() },
        partition: shelf,
        allow: (c) => ({ $default: c.all(isOwner(c), c.not(c.rowIs({ stars: 0 }))) }),
      },
    },
  });

  test("compose in every table that has their columns and roles, as the same AST written inline", () => {
    const [books, reviews] = named.entries;
    expect(books?.allow?.update).toEqual({
      kind: "any",
      of: [
        { kind: "owner", column: "createdBy" },
        { kind: "role", role: "admin" },
      ],
    });
    expect(books?.allow?.delete).toEqual({ kind: "owner", column: "createdBy" });
    expect(reviews?.allow?.$default).toEqual({
      kind: "all",
      of: [
        { kind: "owner", column: "createdBy" },
        { kind: "not", of: { kind: "rowIs", where: { stars: 0 } } },
      ],
    });
    assertType<Equal<ReturnType<typeof canEdit>, PolicyNode>>();
  });

  test("a table without the rule's column does not compile, nor combinators without its role", () => {
    const rejected = () =>
      syncSchema({
        tables: {
          notes: {
            columns: { id: t.uuid().primaryKey(), author: t.text() },
            partition: org,
            // @ts-expect-error `notes` has no `createdBy`
            allow: (c) => ({ $default: isOwner(c) }),
          },
        },
      });
    expect(rejected).toBeInstanceOf(Function);
    // `syncSchema` hands every table `role(name: string)`; where the roles are known — a
    // `drizzleTable`, or combinators typed by hand — a rule naming another role does not compile
    const readers = combinators<{ createdBy: AnyColumn }, "reader">();
    // @ts-expect-error `reader` is the only role
    expect(isAdmin(readers)).toEqual({ kind: "role", role: "admin" });
    expect(isOwner(readers)).toEqual({ kind: "owner", column: "createdBy" });
  });

  test("a module-level value rule composes the same, and nothing checks its column", () => {
    // the form E06 first wrote down: `const isOwner = owner("createdBy")`
    const ownsIt = owner("createdBy");
    const valued = syncSchema({
      tables: {
        books: {
          columns: { id: t.uuid().primaryKey(), title: t.text(), createdBy: t.text() },
          partition: org,
          allow: (c) => ({ $default: c.role("member"), update: c.any(ownsIt, c.role("admin")) }),
        },
        // compiles, though `notes` has no `createdBy`: the typed function form is what catches it
        notes: {
          columns: { id: t.uuid().primaryKey(), author: t.text() },
          partition: org,
          allow: () => ({ $default: ownsIt }),
        },
      },
    });
    const [books, notes] = valued.entries;
    expect(books?.allow?.update).toEqual(named.entries[0]?.allow?.update);
    expect(notes?.allow?.$default).toEqual({ kind: "owner", column: "createdBy" });
  });
});
