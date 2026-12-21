import type { ColumnKind, Table as SchemaTable } from "@syncmesh/schema";

import { databaseName } from "@syncmesh/schema";
import { Column, Param, SQL, Table, getColumnTable, getColumns, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { alias, customType, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { tableAlias, tableIdentity } from "./tree.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-reflect-get, typescript/no-unsafe-return -- a Drizzle expression is an arbitrary nesting of selections, fragments and values with no declared shape; `is()` is the parse, and what it does not recognise is handed back by identity */

/**
 * A column of the device's SQLite as a Postgres column's values are held there, so a body
 * written against the app's `pgTable` reads and writes the same JavaScript values on a device.
 * SQLite has no boolean, timestamp or JSON type of its own: a boolean is `0` or `1`, a `Date`
 * epoch milliseconds, JSON its text.
 */
function held(kind: ColumnKind, name: string) {
  switch (kind) {
    case "boolean":
      return integer(name, { mode: "boolean" });
    case "integer":
      return integer(name);
    case "float":
      return real(name);
    case "json":
      return text(name, { mode: "json" });
    case "timestamp":
      return customType<{ data: Date; driverData: number }>({
        dataType: () => "integer",
        toDriver: (value) => value.getTime(),
        fromDriver: (value) => new Date(value),
      })(name);
    case "blob":
      return customType<{ data: Uint8Array }>({ dataType: () => "blob" })(name);
    default:
      return text(name);
  }
}

/** The schema's table a Postgres table was declared as, by the name Postgres knows it under. */
const declaredAs = (tables: readonly SchemaTable[], source: Table) =>
  tables.find((table) => databaseName(table, "postgres") === tableIdentity(source));

/** A Postgres table as the device's SQLite holds it: the same keys and column names, SQLite's value forms. */
function sqliteTwin(source: Table, declared: SchemaTable) {
  const columns = Object.entries(getColumns(source)).map(([key, column]) => {
    const built = held(declared.columns[key]?.def.kind ?? "text", column.name);
    if (column.defaultFn !== undefined) built.$defaultFn(column.defaultFn);
    if (column.onUpdateFn !== undefined) built.$onUpdateFn(column.onUpdateFn);
    return [key, built] as const;
  });
  return sqliteTable(String(declared.name), Object.fromEntries(columns));
}

/**
 * Turns the app's Postgres tables, and every column of them an expression names, into the
 * tables the device's SQLite holds: `twins(tables)(value)`. A value that names none is handed
 * back as it is, by identity.
 *
 * A column is matched by its database name, and a bound value takes the SQLite column's encoder,
 * so `eq(notes.done, true)` compares with `1` on a device as it compares with `true` on Postgres.
 * An alias of a table has a twin of its own under the alias's name, so a table joined to itself
 * is two tables on a device as it is on Postgres. A table the schema does not declare is left as
 * it is.
 */
export function twins(tables: readonly SchemaTable[]) {
  const made = new WeakMap<Table, Table>();
  /** One twin per alias of a table: Drizzle hands out a new object for an alias at every column. */
  const aliased = new Map<string, Table>();
  const twinned = (source: Table, declared: SchemaTable): Table => {
    const called = tableAlias(source);
    if (called === undefined) return sqliteTwin(source, declared);
    const name = `${declared.name}\n${called}`;
    const twin = aliased.get(name) ?? alias(sqliteTwin(source, declared), called);
    aliased.set(name, twin);
    return twin;
  };
  const table = (source: Table): Table => {
    if (!is(source, PgTable)) return source;
    const known = made.get(source);
    if (known !== undefined) return known;
    const declared = declaredAs(tables, source);
    const twin = declared === undefined ? source : twinned(source, declared);
    made.set(source, twin);
    return twin;
  };
  const column = (source: Column): Column => {
    const from = getColumnTable(source);
    const to = table(from);
    if (to === from) return source;
    return Object.values(getColumns(to)).find((at) => at.name === source.name) ?? source;
  };
  const translate = (value: unknown): unknown => {
    if (is(value, Table)) return table(value);
    if (is(value, Column)) return column(value);
    if (is(value, Param)) {
      if (!is(value.encoder, Column)) return value;
      const encoder = column(value.encoder);
      return encoder === value.encoder ? value : new Param(value.value, encoder);
    }
    if (Array.isArray(value)) {
      const mapped = value.map(translate);
      return mapped.every((part, index) => part === value[index]) ? value : mapped;
    }
    if (is(value, SQL) || is(value, SQL.Aliased)) return fragment(value);
    if (
      typeof value === "object" &&
      value !== null &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      const mapped = Object.entries(value).map(([key, part]) => [key, translate(part)] as const);
      // SAFETY: a plain object, read by its own keys; the prototype check above is the parse
      const before: Readonly<Record<string, unknown>> = value as never;
      return mapped.every(([key, part]) => part === before[key])
        ? value
        : Object.fromEntries(mapped);
    }
    return value;
  };
  /** A fragment with its chunks translated: the same object where nothing in it named a table. */
  const fragment = (value: SQL | SQL.Aliased): unknown => {
    const key = is(value, SQL) ? "queryChunks" : "sql";
    // the one field of a Drizzle fragment that holds what it is made of
    const original: unknown = Reflect.get(value, key);
    const mapped = translate(original);
    if (mapped === original) return value;
    return new Proxy(value, {
      // a forwarding trap: every other field is the fragment's own
      get: (target, property) => (property === key ? mapped : Reflect.get(target, property)),
    });
  };
  return translate;
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-reflect-get, typescript/no-unsafe-return */
