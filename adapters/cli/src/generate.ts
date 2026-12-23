import type { SqlDriver } from "@syncmesh/storage";

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Flags } from "./options.js";

import { loadSchema } from "./look.js";
import { Misused, openDatabase } from "./options.js";
import { warnUnowned } from "./unowned.js";

/** One column of one of syncmesh's own tables, as the database describes it. */
interface OwnColumn {
  readonly table: string;
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly fallback: string | null;
}

/** The Drizzle builder for each Postgres type syncmesh's own tables use. */
const BUILDERS = new Map([
  ["text", "text()"],
  ["integer", "integer()"],
  ["bigint", `bigint({ mode: "bigint" })`],
  ["boolean", "boolean()"],
  ["bytea", "bytea()"],
  ["jsonb", "jsonb()"],
  ["timestamp with time zone", "timestamp({ withTimezone: true })"],
]);

const camel = (name: string): string =>
  name.replaceAll(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());

const readColumns = async (driver: SqlDriver): Promise<readonly OwnColumn[]> =>
  (
    await driver.all(
      `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'syncmesh'
       ORDER BY table_name, ordinal_position`,
    )
  ).map(([table, name, type, nullable, fallback]) => ({
    table: String(table),
    name: String(name),
    type: String(type),
    required: nullable === "NO",
    fallback: fallback === null || fallback === undefined ? null : String(fallback),
  }));

/** Each table's primary key, its columns in order. */
const readKeys = async (driver: SqlDriver): Promise<ReadonlyMap<string, readonly string[]>> => {
  const rows = await driver.all(
    `SELECT c.relname, a.attname FROM pg_index i
     JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(num, at) ON TRUE
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num
     WHERE i.indisprimary AND n.nspname = 'syncmesh' ORDER BY c.relname, k.at`,
  );
  const keys = new Map<string, string[]>();
  for (const [table, column] of rows)
    keys.set(String(table), [...(keys.get(String(table)) ?? []), String(column)]);
  return keys;
};

const columnLine = (column: OwnColumn, key: readonly string[]): string => {
  const serial = column.fallback?.startsWith("nextval(") === true;
  const built = serial ? `bigserial({ mode: "bigint" })` : BUILDERS.get(column.type);
  if (built === undefined)
    throw new Error(`${column.table}.${column.name} is a ${column.type}, which this cannot write`);
  const named = built.replace("(", `("${column.name}"${built.includes("({") ? ", " : ""}`);
  const only = key.length === 1 && key[0] === column.name;
  const fallback = column.fallback === null || serial ? "" : `.default(sql\`${column.fallback}\`)`;
  return `  ${camel(column.name)}: ${named}${only ? ".primaryKey()" : column.required ? ".notNull()" : ""}${fallback},`;
};

/** syncmesh's own tables as a Drizzle schema file, for drizzle-kit to migrate with the app's. */
const drizzleFile = (
  columns: readonly OwnColumn[],
  keys: ReadonlyMap<string, readonly string[]>,
): string => {
  const tables = new Map<string, OwnColumn[]>();
  for (const column of columns)
    tables.set(column.table, [...(tables.get(column.table) ?? []), column]);
  const bodies = [...tables].map(([table, own]) => {
    const key = keys.get(table) ?? [];
    const lines = own.map((column) => columnLine(column, key)).join("\n");
    const extra =
      key.length > 1
        ? `, (table) => [primaryKey({ columns: [${key.map((name) => `table.${camel(name)}`).join(", ")}] })]`
        : "";
    return `export const ${camel(table)} = syncmesh.table("${table}", {\n${lines}\n}${extra});`;
  });
  return `// Written by \`bunx syncmesh generate\`. syncmesh's own tables: read them if you like, and
// change nothing here. Run it again after an upgrade.
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  customType,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array }>({ dataType: () => "bytea" });

export const syncmesh = pgSchema("syncmesh");

${bodies.join("\n\n")}
`;
};

/** What drizzle-kit has no words for: the indexes, the functions, the triggers and the layout's version. */
const triggerFile = async (driver: SqlDriver): Promise<string> => {
  const texts = async (sql: string): Promise<readonly string[]> =>
    (await driver.all(sql)).map(([text]) => String(text));
  const indexes = await texts(
    `SELECT replace(indexdef, 'CREATE INDEX', 'CREATE INDEX IF NOT EXISTS') FROM pg_indexes
     WHERE schemaname = 'syncmesh' AND indexdef LIKE 'CREATE INDEX%' ORDER BY indexname`,
  );
  const functions = await texts(
    `SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'syncmesh' ORDER BY p.proname`,
  );
  const triggers = await driver.all(
    `SELECT pg_get_triggerdef(t.oid), quote_ident(t.tgname), t.tgrelid::regclass::text FROM pg_trigger t
     JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'syncmesh' AND NOT t.tgisinternal ORDER BY t.tgrelid::regclass::text, t.tgname`,
  );
  const versions = await driver.all(
    `SELECT key, value FROM syncmesh.meta WHERE key LIKE '%version%' OR key = 'schema' ORDER BY key`,
  );
  const quoted = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  return [
    "-- Written by `bunx syncmesh generate`. Run it after the tables are made, by a role that may.",
    ...indexes.map((sql) => `${sql};`),
    ...functions.map((sql) => `${sql};`),
    ...triggers.flatMap(([sql, name, table]) => [
      `DROP TRIGGER IF EXISTS ${String(name)} ON ${String(table)};`,
      `${String(sql)};`,
      `ALTER TABLE ${String(table)} ENABLE ALWAYS TRIGGER ${String(name)};`,
    ]),
    ...versions.map(
      ([key, value]) =>
        `INSERT INTO syncmesh.meta (key, value) VALUES (${quoted(String(key))}, ${quoted(String(value))}) ON CONFLICT (key) DO NOTHING;`,
    ),
    "",
  ].join("\n\n");
};

/**
 * `bunx syncmesh generate`: syncmesh's own tables as a Drizzle schema file, so drizzle-kit
 * migrates them with the app's, and beside it the triggers as SQL. Read from a development
 * database the server has started on, which has exactly what this version makes. With `--schema` it
 * also names the tables whose rules say whose a row is and that no export or erasure would find.
 */
export async function generate(_words: readonly string[], flags: Flags): Promise<string> {
  const { driver, close } = await openDatabase(flags);
  try {
    if (driver.dialect !== "postgres")
      throw new Misused("on SQLite the server makes its own tables; this is for Postgres");
    const columns = await readColumns(driver);
    if (columns.length === 0)
      throw new Misused(
        "this database has no syncmesh tables yet: start the server on it once, in development, and run this again",
      );
    const out = flags.out ?? ".";
    await mkdir(out, { recursive: true });
    const [tables, triggers] = [
      join(out, "syncmesh-schema.ts"),
      join(out, "syncmesh-triggers.sql"),
    ];
    await writeFile(tables, drizzleFile(columns, await readKeys(driver)));
    await writeFile(triggers, await triggerFile(driver));
    const warnings =
      flags.schema === undefined ? [] : warnUnowned((await loadSchema(flags)).entries);
    return [`Wrote ${tables} and ${triggers}.`, ...warnings].join("\n");
  } finally {
    await close();
  }
}
