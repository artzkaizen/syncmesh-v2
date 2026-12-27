import { is, Column, SQL, getColumnTable, getTableName, aliasedTableColumn } from "drizzle-orm";
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, typescript/no-unsafe-return -- Drizzle expressions accept arbitrary nested selections. Preserve unrecognized values by identity. */
// The scoped source is a subquery alias. PostgreSQL rejects schema.table.column outside
// that subquery. Keep the original table metadata for invalidation and change only how
// the outer column renders. Leave values, inner queries and the caller's SQL untouched.
const originals = new WeakMap<Column, Column>();
/** A rebound column keeps its original parameter encoder for selective equality checks. */
export const originalColumn = (column: Column) => originals.get(column) ?? column;
const schemaSymbol = Symbol.for("drizzle:Schema");
export function outer(value: unknown): unknown {
  if (is(value, Column)) {
    const table = getColumnTable(value);
    if (!Reflect.get(table, schemaSymbol)) return value;
    const alias = aliasedTableColumn(value, getTableName(table));
    originals.set(alias, value);
    return alias;
  }
  if (Array.isArray(value)) {
    const mapped = value.map(outer);
    return mapped.every((part, index) => part === value[index]) ? value : mapped;
  }
  if (is(value, SQL) || is(value, SQL.Aliased)) {
    const key = is(value, SQL) ? "queryChunks" : "sql";
    const original = Reflect.get(value, key);
    const mapped = outer(original);
    if (mapped === original) return value;
    // oxlint-disable-next-line anti-slop/no-known-value-widening -- forward a Drizzle expression through the same opaque builder boundary
    return new Proxy(value, {
      get: (target, property) => (property === key ? mapped : Reflect.get(target, property)),
    });
  }
  return value;
}

export function projection(value: unknown): unknown {
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(
      Object.entries(value).map(([key, column]) => [key, projection(column)]),
    );
  return outer(value);
}
