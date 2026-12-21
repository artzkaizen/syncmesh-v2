import { Column, Param, SQL, StringChunk, Subquery, Table, is } from "drizzle-orm";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- what a builder method is handed is whatever the app passed Drizzle: `is()` is the parse, and anything it does not recognise is left alone */

/** The builder methods whose first argument is what rows are read from. */
export const SOURCES: ReadonlySet<string | symbol> = new Set([
  "from",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "crossJoin",
  "innerJoinLateral",
  "leftJoinLateral",
  "crossJoinLateral",
]);

/** Sources `db` is handed directly, or that only a write's builder has. */
const NAMED_SOURCES: ReadonlySet<string | symbol> = new Set([...SOURCES, "$count", "using"]);

const SELECTS = /\bselect\b/i;

const REFUSAL =
  "db reads the schema's tables through the tables themselves, each limited to the call's partition and to what its user may read. This call hands it raw SQL that selects, or that stands where a table does, and raw SQL names its tables as text, which nothing can limit: build the read with the table (a subquery made from `db` is fine)";

/** A query a builder made, which runs when awaited: `db.$count(table)` is one, and is SQL too. */
const builtQuery = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function";

/** What the handle built itself, or a value Drizzle binds: none of it is the app's SQL text. */
const opaque = (value: unknown): boolean =>
  is(value, Subquery) ||
  is(value, Table) ||
  is(value, Column) ||
  is(value, Param) ||
  builtQuery(value);

/** Whether SQL text the app wrote, anywhere in what it passed, selects rows by itself. */
const selects = (value: unknown): boolean => {
  if (opaque(value)) return false;
  if (is(value, StringChunk)) return value.value.some((text) => SELECTS.test(text));
  if (is(value, SQL)) return value.queryChunks.some(selects);
  if (is(value, SQL.Aliased)) return selects(value.sql);
  if (Array.isArray(value)) return value.some(selects);
  if (typeof value !== "object" || value === null) return false;
  return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).some(selects);
};

/**
 * Refuses raw SQL that could read a table the handle never saw: a fragment standing as a
 * source, and a fragment that selects. A handle limits a read by replacing each table object
 * with what its caller may read of it, and a table named in text is not one.
 *
 * @throws {TypeError} When `args` hand `method` such SQL.
 */
export function refuseRawReads(method: string | symbol, args: readonly unknown[]): void {
  const [first] = args;
  const stands = NAMED_SOURCES.has(method) && !opaque(first) && is(first, SQL);
  if (stands || args.some(selects)) throw new TypeError(REFUSAL);
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
