import type { SQLWrapper } from "drizzle-orm";

import {
  Column,
  SQL,
  StringChunk,
  Subquery,
  Table,
  and,
  getColumnTable,
  inArray,
  is,
} from "drizzle-orm";
import { PgColumn } from "drizzle-orm/pg-core";
import { postgresJsCodecs } from "drizzle-orm/postgres-js/codecs";

import type { Runnable } from "./live.js";
import type { Cell, Cells } from "./order.js";

import { compareCells } from "./order.js";
import { tableIdentity, walkSql } from "./tree.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof -- this file reads a query builder's own internals: a select's projection is whatever the caller selected, its source whatever they selected it from, and Drizzle's `is()` is the parse that turns either into something with a contract. Typing the input narrower than `unknown` here would be a claim about a shape nobody promised */

/**
 * A query whose answer can be **maintained** from the keys a fold names, instead of re-read.
 *
 * A fold hands live queries the exact `(table, key)` pairs it wrote (`FoldBatch.writeKeys`).
 * Given those, the new answer to `SELECT … WHERE … ORDER BY … LIMIT n` is the old answer with
 * those keys taken out and their current rows — read back with one small statement — put in at
 * the position the same `ORDER BY` gives them. Nothing else in the list can have moved, because
 * nothing else was written. The cost is the size of the change, not the size of the list.
 *
 * Only some queries admit that, and the checks in {@link windowPlan} are what say which. A query
 * that fails one is not broken and is not slower than it was: it re-runs, exactly as every query
 * did before this existed.
 */
export interface LiveWindow<T> {
  /** The one table this query draws rows from. A fold that wrote any *other* table it reads forces a re-run. */
  readonly table: string;
  /** The row's primary key, as the string a `RowKey` is. */
  readonly rowKey: (row: T) => string;
  /** SQLite's own ordering of two rows under this query's `ORDER BY`. */
  readonly order: (left: T, right: T) => number;
  /** The `LIMIT`, or `undefined` for a query that draws everything it matches. */
  readonly limit: number | undefined;
  /** The same question asked of these keys alone and unlimited — the one statement maintenance costs. */
  readonly probe: (keys: readonly string[]) => Runnable<T> | undefined;
}

/**
 * The select Drizzle built, before a dialect rendered it.
 *
 * Structural rather than imported, because the two dialects declare their own
 * (`SQLiteSelectConfig`, `PgSelectConfig`) and this package must read either without loading
 * `pg-core` onto a phone. Every field named here is on both.
 */
interface SelectConfig {
  readonly fields: Record<string, unknown>;
  where?: SQL | undefined;
  readonly having?: unknown;
  readonly table: unknown;
  limit?: unknown;
  offset?: unknown;
  readonly joins?: readonly unknown[] | undefined;
  readonly orderBy?: readonly unknown[] | undefined;
  readonly groupBy?: readonly unknown[] | undefined;
  readonly distinct?: boolean | undefined;
  readonly setOperators?: readonly unknown[] | undefined;
  readonly withList?: readonly unknown[] | undefined;
}

export const selectConfig = (query: SQLWrapper): SelectConfig | undefined => {
  // SAFETY: `_` is Drizzle's own bag on every select, read here only to be probed; nothing is
  // assumed about it beyond the three checks below
  const bag: unknown = (query as { readonly _?: unknown })._;
  if (typeof bag !== "object" || bag === null || !("config" in bag)) return undefined;
  const config = bag.config;
  if (typeof config !== "object" || config === null) return undefined;
  if (!("fields" in config) || !("table" in config)) return undefined;
  /* oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: a bag carrying `config.fields` and `config.table` is a built select, and `SelectConfig` names only fields both dialects declare; every one of them is read back through a guard */
  return config as unknown as SelectConfig;
};

/**
 * The single table a source is a view of: the table itself, or a select over one — which is
 * what `read(table)` hands back, the table with the caller's read rule compiled in. A source that
 * names two tables is a join, and a join can hand out one table's key twice.
 */
const soleTable = (source: unknown): string | undefined => {
  if (is(source, Table)) return tableIdentity(source);
  if (!is(source, Subquery)) return undefined;
  const named = new Set<string>();
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a chunk, or a field a select named: `is()` is the parse
  const name = (chunk: unknown) => {
    if (is(chunk, Table)) named.add(tableIdentity(chunk));
    else if (is(chunk, Column)) named.add(tableIdentity(getColumnTable(chunk)));
  };
  walkSql(source._.sql, name);
  // a source read under another name (an alias, a served view) is not in the SQL as a table:
  // its columns say which table it is
  for (const field of Object.values(source._.selectedFields)) name(field);
  const [only] = named;
  return named.size === 1 ? only : undefined;
};

/**
 * Whether every column a source hands out is one of its table's own, none computed.
 *
 * A subquery that *computed* a column cannot be probed, and that rejection is load-bearing:
 * `issues.list` with `perStatus` numbers its rows with `row_number() OVER (PARTITION BY
 * status …)`, whose value depends on every other row in the partition. A probe restricted to the
 * keys a fold wrote would number those keys 1, 2, 3, and the outer `WHERE within <= n` would
 * admit rows that belong nowhere near the top of their column.
 */
const plainFields = (source: unknown): boolean =>
  !is(source, Subquery) ||
  Object.values(source._.selectedFields).every((field) => is(field, Column));

/**
 * Which output field each of the source's columns became, and `undefined` if any field is not a
 * plain column.
 *
 * Matched by column name rather than by identity, because a subquery hands out a fresh proxy per
 * access — `source.rank` is not `source.rank` — so the only stable thing the two sides share is
 * the name. Within one source that is unique, which is what makes the map a map.
 */
const fieldsByColumn = (
  fields: Record<string, unknown>,
): ReadonlyMap<string, string> | undefined => {
  const named = new Map<string, string>();
  for (const [field, value] of Object.entries(fields)) {
    if (!is(value, Column)) return undefined;
    named.set(value.name, field);
  }
  return named;
};

/** The one field carrying the primary key, which is what a `RowKey` is — or nothing to key by. */
const primaryKeyField = (fields: Record<string, unknown>): string | undefined => {
  const keyed = Object.entries(fields)
    .filter(([, value]) => is(value, Column) && value.primary)
    .map(([field]) => field);
  // a key spread over two columns is not one string, and a row a fold names is
  return keyed.length === 1 ? keyed[0] : undefined;
};

/**
 * Whether this is one plain select over one source.
 *
 * Every shape rejected here makes a row's presence, or its value, depend on rows the fold did
 * not name — a join's other side, a group's other members, a second branch of a union.
 */
const isPlain = (config: SelectConfig): boolean => {
  const composed =
    (config.joins?.length ?? 0) +
    (config.groupBy?.length ?? 0) +
    (config.setOperators?.length ?? 0) +
    (config.withList?.length ?? 0);
  return composed === 0 && config.having === undefined && config.distinct !== true;
};

/** One `ORDER BY` term, once it is known to be a plain column and a direction. */
interface Sorted {
  readonly field: string;
  readonly descending: boolean;
}

const DIRECTION = /^\s*(asc|desc)\s*$/i;

/**
 * `ORDER BY` as a list of (field, direction), or `undefined` for anything else.
 *
 * `asc(col)` and `desc(col)` are the only two shapes read here, because they are the only two
 * whose ordering can be reproduced from the row in hand. `issues.search` sorts by
 * `sql`${number} = ${n} desc`` — an expression over a bind — and so re-runs, which is the right
 * answer: nothing on the row says what that predicate evaluates to.
 */
const sortedBy = (
  terms: readonly unknown[],
  byColumn: ReadonlyMap<string, string>,
): readonly Sorted[] | undefined => {
  const order: Sorted[] = [];
  for (const term of terms) {
    if (is(term, Column)) {
      const field = byColumn.get(term.name);
      if (field === undefined) return undefined;
      order.push({ field, descending: false });
      continue;
    }
    if (!is(term, SQL) || term.queryChunks.length !== 3) return undefined;
    const [head, column, tail] = term.queryChunks;
    if (!is(column, Column) || !is(head, StringChunk) || !is(tail, StringChunk)) return undefined;
    if (head.value.join("") !== "") return undefined;
    const direction = DIRECTION.exec(tail.value.join(""))?.[1];
    const field = byColumn.get(column.name);
    if (direction === undefined || field === undefined) return undefined;
    order.push({ field, descending: direction.toLowerCase() === "desc" });
  }
  return order;
};

// SAFETY: a row is whatever the driver returned for this projection — an object of cells under
// the very field names this plan read off that same projection
const rowCell = (row: unknown, field: string): Cell => ((row ?? {}) as Cells)[field];

/** The query's `ORDER BY`, as the comparison that decides where a changed row now belongs. */
const orderBy =
  <T>(sorted: readonly Sorted[]) =>
  (left: T, right: T): number => {
    for (const { field, descending } of sorted) {
      const side = compareCells(rowCell(left, field), rowCell(right, field));
      if (side !== 0) return descending ? -side : side;
    }
    return 0;
  };

/** What {@link windowLimit} says when the window is one this cannot stand behind. */
const REFUSED = Symbol("refused");

/**
 * The `LIMIT` as a number, `undefined` for a query that draws everything, or {@link REFUSED}.
 *
 * A truncated window can only be maintained under a **total** order, and the key is what makes
 * one total. The rows below the limit were never read, and all that is known about them is that
 * they sorted after the last row drawn; with a tie at that boundary an unseen row can sort level
 * with it, and nothing in hand says which of the two belongs in the window.
 */
const windowLimit = (
  config: SelectConfig,
  sorted: readonly Sorted[],
  keyField: string,
): number | undefined | typeof REFUSED => {
  if (config.limit === undefined) return undefined;
  // a placeholder limit is bound at execution, so this build does not know what it is
  if (typeof config.limit !== "number") return REFUSED;
  return sorted.at(-1)?.field === keyField ? config.limit : REFUSED;
};

/**
 * The primary key a row of this query is keyed by, or `undefined` for a query that hands out none.
 *
 * One plain select over one table, projecting its one primary column: the only shape under which
 * a key is unique per row. Looser than {@link windowPlan} on purpose — a computed column, an
 * expression in the `ORDER BY` or an `OFFSET` all stop a query being *maintained* and none of
 * them stops its rows being *keyed*.
 */
export const keyOfRows = <T>(query: Runnable<T>): ((row: T) => string) | undefined => {
  const config = selectConfig(query);
  if (config === undefined || !isPlain(config)) return undefined;
  const keyField = primaryKeyField(config.fields);
  if (keyField === undefined || soleTable(config.table) === undefined) return undefined;
  return (row) => String(rowCell(row, keyField));
};

/**
 * The query's `LIMIT` when the build knows it as a number, and `undefined` for a query with none
 * or one bound at execution: how many rows a run can hand back at most.
 */
export const limitOfRows = (query: SQLWrapper): number | undefined => {
  const limit = selectConfig(query)?.limit;
  return typeof limit === "number" ? limit : undefined;
};

/**
 * The driver's codec for a Postgres column's type (`timestamptz`: text to a `Date`), or
 * `undefined` for a type that has none. Drizzle decodes a driver value there before
 * `mapFromDriverValue`, so a row read off the wire has to as well. The served reads' server is
 * postgres-js, so its table is the one.
 */
const columnCodec = (column: Column) => {
  if (!is(column, PgColumn)) return undefined;
  // `codec` is Drizzle's own (internal) name for the column's type in the codec tables
  const type = "codec" in column ? column.codec : undefined;
  if (typeof type !== "string" || !Object.hasOwn(postgresJsCodecs, type)) return undefined;
  // SAFETY: `type` is one of the table's own keys, checked just above
  return postgresJsCodecs[type as keyof typeof postgresJsCodecs];
};

/** A driver value as the column's own mapping takes it: through its type's codec, if any. */
const normalized = (column: Column, value: unknown) => {
  const codec = columnCodec(column);
  const dimensions = is(column, PgColumn) ? (column.dimensions ?? 0) : 0;
  const decoded: unknown =
    dimensions > 0
      ? (codec?.normalizeArray?.(value, dimensions) ?? value)
      : (codec?.normalize?.(value) ?? value);
  return decoded;
};

/**
 * A row of this query as its columns' driver values, and back: what a row is on the wire.
 *
 * Drizzle hands back mapped values — a `Date` for a timestamp, a parsed object for JSON — and a
 * column knows how to turn each into what the database stores and back again. A field that is
 * not a plain column (a computed `sql` expression) crosses as the value the query returned.
 */
export const driverValues = (query: SQLWrapper) => {
  const fields = selectConfig(query)?.fields ?? {};
  const column = (field: string) => {
    const found = fields[field];
    return is(found, Column) ? found : undefined;
  };
  return {
    /** The row's fields as the database stores them. */
    toDriver: (row: Readonly<Record<string, unknown>>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(row).map(([field, value]) => {
          const at = column(field);
          return [field, at === undefined || value === null ? value : at.mapToDriverValue(value)];
        }),
      ),
    /** The same row as the query would have handed it back. */
    fromDriver: (row: Readonly<Record<string, unknown>>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(row).map(([field, value]) => {
          const at = column(field);
          if (at === undefined || value === null) return [field, value];
          return [field, at.mapFromDriverValue(normalized(at, value))];
        }),
      ),
  };
};

/**
 * The plan for maintaining this query, or `undefined` to say it must re-run.
 *
 * `again` rebuilds the same question — the procedure's handler run a second time — because the
 * probe is that question with a key filter added and the limit dropped, and a Drizzle builder is
 * mutated by its own chained calls: narrowing the one the caller is holding would narrow the
 * query it is about to await.
 */
export const windowPlan = <T>(
  query: Runnable<T>,
  again: () => Runnable<T>,
): LiveWindow<T> | undefined => {
  const config = selectConfig(query);
  // an offset addresses a position, and every position below it moves when a row above changes
  if (config === undefined || !isPlain(config) || config.offset !== undefined) return undefined;

  const table = plainFields(config.table) ? soleTable(config.table) : undefined;
  const byColumn = fieldsByColumn(config.fields);
  const keyField = primaryKeyField(config.fields);
  if (table === undefined || byColumn === undefined || keyField === undefined) return undefined;

  const terms = config.orderBy ?? [];
  const sorted = terms.length === 0 ? undefined : sortedBy(terms, byColumn);
  if (sorted === undefined) return undefined;

  const limit = windowLimit(config, sorted, keyField);
  if (limit === REFUSED) return undefined;

  const probe = (keys: readonly string[]): Runnable<T> | undefined => {
    const fresh = again();
    const narrowed = selectConfig(fresh);
    if (narrowed === undefined) return undefined;
    // taken off the rebuilt query rather than the sample: a subquery mints a fresh column proxy
    // per access, and the filter belongs to the statement that will carry it
    const keyed = narrowed.fields[keyField];
    if (!is(keyed, Column)) return undefined;
    const filter = inArray(keyed, [...keys]);
    narrowed.where = narrowed.where === undefined ? filter : and(narrowed.where, filter);
    // the limit belonged to the window, not to the question: these keys are wanted wherever they
    // now sort, including past the end of what is on screen
    narrowed.limit = undefined;
    return fresh;
  };

  return {
    table,
    rowKey: (row) => String(rowCell(row, keyField)),
    order: orderBy<T>(sorted),
    limit,
    probe,
  };
};
