import type { RowWrite } from "@syncmesh/engine";
import type { Cell, ColumnName, PartitionKey, RowKey, Stamp, TableName } from "@syncmesh/kernel";

import { parsePeerId } from "@syncmesh/kernel";
import { deny, role } from "@syncmesh/policy";
import { ranked, t, table, type Table } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import { captureChanges, installCapture, tableDdl } from "../capture.js";
import { guardStatements } from "../guard.js";
import { partitionPlace } from "../partition-place.js";
import { tablesProjection } from "../projection.js";
import { compileRead } from "../read-filter.js";
import { rlsDdl } from "../rls.js";
import { openPair } from "./pair.js";

/**
 * Where a table keeps each row's partition. A table declared the earlier way keeps the whole key
 * in the hidden `_partition`; one declared as the app's own Drizzle table keeps the id in a
 * column the app named, and its other columns under their database names.
 */
const columns = { id: t.text().primaryKey(), body: t.text(), authorId: t.text() };
const HIDDEN = table("notes", columns);
const OWN = {
  ...table("notes", columns),
  databaseNames: { authorId: "author_id" },
  partitionColumn: { kind: "organization", name: "organization_id" },
} satisfies Table;
const SHARED = {
  ...table("countries", { id: t.text().primaryKey() }),
  partitionColumn: false,
} satisfies Table;

const POSTGRES = {
  dialect: "postgres" as const,
  run: () => Promise.resolve(),
  all: () => Promise.resolve([]),
};
// SAFETY: test fixtures in the documented kind:id form
const ACME = "organization:acme" as PartitionKey;
const peer = parsePeerId("a".repeat(64)).unwrap();
// SAFETY: a logical counter of 0 is the first stamp of its instant
const at: Stamp = { hlc: [Temporal.Instant.fromEpochMilliseconds(1000), 0 as never], peer };
// SAFETY: the keys are the fixture table's own column names
const cells = (values: Record<string, string>) =>
  new Map<ColumnName, Cell>(
    Object.entries(values).map(([k, v]) => [k as ColumnName, { value: v, stamp: at }]),
  );
// SAFETY: the fixture table and row key, and the write shape the fold hands a projection
const folded = (key: string, values: Record<string, string>): RowWrite =>
  ({
    table: "notes" as TableName,
    key: key as RowKey,
    record: { cells: cells({ id: key, ...values }), writeStamp: at, partition: ACME },
  }) as RowWrite;

describe("a table declared the earlier way is stored exactly as it was", () => {
  test("its DDL is the hidden column, and its guard and policy read that column", () => {
    expect(tableDdl(HIDDEN)).toBe(
      'CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY, "body" TEXT, "authorId" TEXT, "_partition" TEXT)',
    );
    expect(tableDdl(HIDDEN, POSTGRES)).toBe(
      'CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY, "body" TEXT, "authorId" TEXT, "_partition" TEXT)',
    );
    expect(
      guardStatements({ dialect: "sqlite" }, [HIDDEN], { stage: ["notes"] }).join("\n"),
    ).toContain(
      `'insert', CAST(NEW."id" AS TEXT), NEW."_partition", NULL, json_object('id', NEW."id", 'body', NEW."body", 'authorId', NEW."authorId")`,
    );
    expect(guardStatements(POSTGRES, [HIDDEN], { stage: ["notes"] }).join("\n")).toContain(
      `'insert', NEW."id"::text, NEW."_partition", NULL, json_build_object('id', NEW."id", 'body', NEW."body", 'authorId', NEW."authorId")::text`,
    );
    expect(rlsDdl(HIDDEN, ranked("member"), undefined).join("\n")).toContain(
      `"_partition" = NULLIF(current_setting('syncmesh.partition', TRUE), '')`,
    );
  });

  test("the fold writes the whole key, and a write stamps it", async () => {
    const driver = await openPair();
    (await installCapture(driver, [HIDDEN])).unwrap();
    await tablesProjection(driver, [HIDDEN]).apply([folded("n1", { body: "first" })]);
    (
      await captureChanges(
        driver,
        [HIDDEN],
        () => driver.run(`INSERT INTO notes (id, body) VALUES ('n2', 'second')`),
        { partition: ACME },
      )
    ).unwrap();
    expect(await driver.all(`SELECT id, _partition FROM notes ORDER BY id`)).toEqual([
      ["n1", "organization:acme"],
      ["n2", "organization:acme"],
    ]);
  });
});

describe("a table declared as the app's own keeps the partition's id in the app's column", () => {
  test("a device's table is derived from it: database names, and the id's column", () => {
    expect(tableDdl(OWN)).toBe(
      'CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY, "body" TEXT, "author_id" TEXT, "organization_id" TEXT)',
    );
    expect(tableDdl(OWN, POSTGRES)).toBe(
      'CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY, "body" TEXT, "author_id" TEXT, "organization_id" TEXT)',
    );
    // a partition with one instance has no id to keep
    expect(tableDdl(SHARED)).toBe('CREATE TABLE IF NOT EXISTS "countries" ("id" TEXT PRIMARY KEY)');
    expect(partitionPlace(SHARED, { dialect: "sqlite" })).toBeUndefined();
  });

  test("an image is keyed by the column's own name and read from its database name", () => {
    const staged = guardStatements({ dialect: "sqlite" }, [OWN], { stage: ["notes"] }).join("\n");
    // the whole key is rebuilt from the id, so a staged write files the partition it is in
    expect(staged).toContain(
      `'insert', CAST(NEW."id" AS TEXT), ('organization:' || NEW."organization_id"), NULL, json_object('id', NEW."id", 'body', NEW."body", 'authorId', NEW."author_id")`,
    );
    expect(guardStatements(POSTGRES, [OWN], { stage: ["notes"] }).join("\n")).toContain(
      `'insert', NEW."id"::text, ('organization:' || NEW."organization_id"), NULL, json_build_object('id', NEW."id", 'body', NEW."body", 'authorId', NEW."author_id")::text`,
    );
  });

  test("a rule and the row-level policy name the column as the database does", () => {
    const allow = { $default: deny, read: { kind: "owner", column: "authorId" } } as const;
    expect(rlsDdl(OWN, ranked("member"), allow).join("\n")).toContain(
      `('organization:' || "organization_id") = NULLIF(current_setting('syncmesh.partition', TRUE), '')`,
    );
    const compiled = compileRead(OWN, ranked("member"), allow, { account: "ada", claims: {} });
    expect(compiled).toEqual({ sql: `"author_id" = ?`, params: ["ada"] });
    expect(
      compileRead(
        HIDDEN,
        ranked("member"),
        { $default: deny, read: role("member") },
        {
          account: "ada",
          role: "member",
          claims: {},
        },
      ).sql,
    ).toBe("1");
  });

  test("the fold writes the id, and a write fills it in where the app left it out", async () => {
    const driver = await openPair();
    (await installCapture(driver, [OWN])).unwrap();
    await tablesProjection(driver, [OWN]).apply([folded("n1", { body: "first", authorId: "ada" })]);
    const captured = await captureChanges(
      driver,
      [OWN],
      () => driver.run(`INSERT INTO notes (id, body, author_id) VALUES ('n2', 'second', 'bo')`),
      { partition: ACME },
    );
    // the change is keyed by the column's own name, and carries no partition column
    expect(
      captured.unwrap().map((change) => change.kind === "insert" && Object.fromEntries(change.row)),
    ).toEqual([{ id: "n2", body: "second", authorId: "bo" }]);
    expect(
      await driver.all(`SELECT id, author_id, organization_id FROM notes ORDER BY id`),
    ).toEqual([
      ["n1", "ada", "acme"],
      ["n2", "bo", "acme"],
    ]);
  });

  test("a row set to another partition's id is refused, inserted or updated", async () => {
    const driver = await openPair();
    (await installCapture(driver, [OWN])).unwrap();
    await tablesProjection(driver, [OWN]).apply([folded("n1", { body: "first", authorId: "ada" })]);
    const inserted = await captureChanges(
      driver,
      [OWN],
      () =>
        driver.run(`INSERT INTO notes (id, body, organization_id) VALUES ('n2', 'x', 'globex')`),
      { partition: ACME },
    );
    expect(inserted.isErr() && inserted.error).toMatchObject({ _tag: "WrongPartition" });
    const moved = await captureChanges(
      driver,
      [OWN],
      // it changes no column of the schema, and is seen all the same
      () => driver.run(`UPDATE notes SET organization_id = 'globex'`),
      { partition: ACME },
    );
    expect(moved.isErr() && moved.error).toMatchObject({ _tag: "WrongPartition" });
    const cleared = await captureChanges(
      driver,
      [OWN],
      () => driver.run(`UPDATE notes SET body = 'cleared', organization_id = NULL`),
      { partition: ACME },
    );
    expect(cleared.isErr() && cleared.error).toMatchObject({ _tag: "WrongPartition" });
    // a row deleted and made again in one write is placed like any row the write made
    const remade = await captureChanges(
      driver,
      [OWN],
      async () => {
        await driver.run(`DELETE FROM notes WHERE id = 'n1'`);
        await driver.run(`INSERT INTO notes (id, body) VALUES ('n1', 'first')`);
      },
      { partition: ACME },
    );
    expect(remade.isOk()).toBe(true);
    // both rolled back: the one row is where the fold put it
    expect(await driver.all(`SELECT id, body, organization_id FROM notes`)).toEqual([
      ["n1", "first", "acme"],
    ]);
  });
});
