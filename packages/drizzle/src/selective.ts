import type { Engine, FoldBatch } from "@syncmesh/engine";
import type { ColumnName, RowKey, TableName } from "@syncmesh/kernel";
import type { SQLWrapper } from "drizzle-orm";

import { databaseName } from "@syncmesh/schema";
import { Column, Param, StringChunk, Table, getColumnTable, is } from "drizzle-orm";

import type { FaceDeps } from "./face.js";

import { originalColumn } from "./outer.js";
import { tableIdentity } from "./tree.js";
import { selectConfig } from "./window.js";

/** Only a subquery that our read compiler made can stand for a base table. */
const sources = new WeakSet<object>();
export function readSource<T extends object>(source: T): T {
  sources.add(source);
  return source;
}

const chunk = (value: ReturnType<SQLWrapper["getSQL"]>["queryChunks"][number], text: string) =>
  is(value, StringChunk) && value.value.join("") === text;

function equality(query: SQLWrapper) {
  const config = selectConfig(query);
  if (!config || config.limit !== undefined || !config.where) return;
  if (!is(config.table, Table) && (!(config.table instanceof Object) || !sources.has(config.table)))
    return;
  const parts = config.where.queryChunks;
  const [start, column, operator, param, end] = parts;
  if (
    parts.length !== 5 ||
    ![start, end].every((value) => chunk(value, "")) ||
    !chunk(operator, " = ")
  )
    return;
  if (!is(column, Column) || !is(param, Param) || param.encoder !== originalColumn(column)) return;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- only literal text equality has the cell's exact representation
  if (typeof param.value !== "string" || column.getSQLType() !== "text") return;
  return { column: column.name, table: tableIdentity(getColumnTable(column)), value: param.value };
}

type Listener = (batch: FoldBatch) => void;

function indexColumn(engine: Engine, table: TableName, column: ColumnName) {
  const prior = new Map<RowKey, string>();
  const buckets = new Map<string, Set<Listener>>();
  function remember(key: RowKey) {
    const value = engine.row(table, key)?.get(column);
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- null and missing cells never equal a text parameter
    if (typeof value === "string") prior.set(key, value);
    else prior.delete(key);
  }
  function rebuild() {
    prior.clear();
    for (const key of engine.state().get(table)?.keys() ?? []) remember(key);
  }
  rebuild();
  const off = engine.onFoldBatch((batch) => {
    if (!batch.writeTables.has(table)) return;
    const keys = batch.writeKeys.get(table);
    const affected = new Set<string>();
    // Derived outputs cannot themselves be routing columns. A keyed derived write
    // therefore wakes the row's current bucket. Unknown dependency keys wake all.
    if (!keys?.size) {
      rebuild();
      for (const value of buckets.keys()) affected.add(value);
    } else {
      for (const key of keys) {
        const old = prior.get(key);
        remember(key);
        const next = prior.get(key);
        if (old !== undefined) affected.add(old);
        if (next !== undefined) affected.add(next);
      }
    }
    for (const value of affected) for (const listener of buckets.get(value) ?? []) listener(batch);
  });
  return { buckets, off };
}

// Only routing keys are shared. Each listener executes its own authorized SQL.
const routing = new WeakMap<Engine, Map<string, ReturnType<typeof indexColumn>>>();
/**
 * Shares one scan per engine and column until the last interested view leaves. `undefined` on an
 * engine that loads rows on demand: it holds no table to index, so every fold wakes each view.
 */
export function selectiveFolds(deps: FaceDeps) {
  if (deps.engine["~rows"] !== undefined) return undefined;
  const indexes = routing.get(deps.engine) ?? new Map<string, ReturnType<typeof indexColumn>>();
  routing.set(deps.engine, indexes);
  return (query: SQLWrapper, table: string | undefined, listen: Listener) => {
    const match = equality(query);
    if (!match || match.table !== table) return deps.engine.onFoldBatch(listen);
    const entry = deps.schema.entries.find(
      (e) => databaseName(e.table, deps.driver.dialect ?? "sqlite") === table,
    );
    const name = entry?.table.columnNames[match.column];
    const def = entry?.table.columns[match.column]?.def;
    if (
      !entry ||
      !name ||
      def?.kind !== "text" ||
      def.derived ||
      entry.fields ||
      entry.partition === "local"
    )
      return deps.engine.onFoldBatch(listen);
    const id = JSON.stringify([table, name]);
    const index = indexes.get(id) ?? indexColumn(deps.engine, entry.table.name, name);
    indexes.set(id, index);
    const bucket = index.buckets.get(match.value) ?? new Set<Listener>();
    index.buckets.set(match.value, bucket.add(listen));
    return () => {
      bucket.delete(listen);
      if (!bucket.size) index.buckets.delete(match.value);
      if (!index.buckets.size) {
        index.off();
        indexes.delete(id);
      }
    };
  };
}
