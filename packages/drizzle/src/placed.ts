import type { PartitionKey } from "@syncmesh/kernel";
import type { SqlDialect } from "@syncmesh/storage";

import { WrongPartition } from "@syncmesh/engine";
import { partitionId, partitionKind } from "@syncmesh/kernel";
import { databaseName } from "@syncmesh/schema";
import { Table, getColumns, is } from "drizzle-orm";

import type { ReadSchema } from "./read.js";

import { refuseRawReads } from "./raw-sql.js";
import { tableIdentity } from "./tree.js";
import { twins } from "./twin.js";

/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-get, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening, typescript/no-unsafe-return -- a forwarding layer over Drizzle's builders, like `scoped.ts`: chained class instances with no public interface to narrow to. Every value came from Drizzle or the app and goes straight back to Drizzle; what is inspected is a table, with Drizzle's own `is()`, and the row object an insert was handed */

type Builder = Record<string | symbol, unknown>;

/** What a builder answers that is a result or a finished part, never another builder to chain on. */
const ENDS = new Set<string | symbol>([
  "then",
  "catch",
  "finally",
  "execute",
  "all",
  "get",
  "run",
  "toSQL",
  "getSQL",
  "prepare",
  "as",
]);

/** What a handle is about, for the tables that are the app's own Drizzle tables. */
export interface PlacedDeps {
  readonly schema: ReadSchema;
  readonly dialect: SqlDialect;
  /** The partition the handle writes under and reads from; absent for a handle about none. */
  readonly partition: PartitionKey | undefined;
}

/** The column of a table an insert is filled in, and the id it is filled with. */
interface Filling {
  readonly table: string;
  readonly key: string;
  readonly id: string;
}

/**
 * What a handle does for tables declared as the app's own Drizzle tables, or `undefined` for a
 * schema with none, whose handle is Drizzle's as it is.
 *
 * - `db`: an insert is given the id of the handle's partition in the table's column for it, and
 *   one that names another partition's id is refused with `WrongPartition`. Raw SQL that selects,
 *   or that stands where a table does, is refused ({@link refuseRawReads}).
 * - On a device, a body written against the app's `pgTable` runs on SQLite: each table and
 *   column it names is the one the device holds ({@link twins}).
 */
export function placement(deps: PlacedDeps) {
  const { schema, dialect, partition } = deps;
  const tables = schema.entries.map((entry) => entry.table);
  if (!tables.some((table) => table.partitionColumn !== undefined)) return undefined;
  const local = dialect === "sqlite" ? twins(tables) : (value: unknown) => value;

  /** The column an insert into `source` is filled in under this handle's partition, if it has one. */
  const filling = (source: unknown): Filling | undefined => {
    if (partition === undefined || !is(source, Table)) return undefined;
    const name = tableIdentity(source);
    const own = tables.find((table) => databaseName(table, dialect) === name)?.partitionColumn;
    if (own === undefined || own === false || own.kind !== partitionKind(partition))
      return undefined;
    const held = Object.entries(getColumns(source)).find(([, column]) => column.name === own.name);
    return held === undefined
      ? undefined
      : { table: name, key: held[0], id: partitionId(partition) };
  };

  /** One row of an insert with the partition's id filled in; a row naming another is refused. */
  const filled = (fill: Filling, row: unknown) => {
    if (typeof row !== "object" || row === null) return row;
    const given = (row as Record<string, unknown>)[fill.key];
    if (given === undefined) return { ...row, [fill.key]: fill.id };
    if (typeof given === "string" && given !== fill.id)
      throw new WrongPartition({
        table: fill.table,
        expected: String(partition),
        message: `${fill.table}.${fill.key} holds the id of the partition a row is in, ${fill.id} for this write; an insert does not name another (${given})`,
      });
    return row;
  };

  const wrap = <B extends object>(builder: B, fill?: Filling): B =>
    new Proxy(builder as Builder, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        const method = value.bind(target);
        if (ENDS.has(property))
          return (...args: readonly unknown[]) => {
            refuseRawReads(property, args);
            return method(...args);
          };
        return (...args: readonly unknown[]) => {
          refuseRawReads(property, args);
          if (property === "transaction") {
            const [body, ...rest] = args;
            return method(
              typeof body === "function" ? (tx: Builder) => body(wrap(tx)) : body,
              ...rest,
            );
          }
          const [first, ...rest] = args.map(local);
          // `insert(table)` is where a write names its table; `values` is where its rows arrive
          const next = property === "insert" ? filling(first) : fill;
          const rows =
            property === "values" && fill !== undefined
              ? Array.isArray(first)
                ? first.map((row) => filled(fill, row))
                : filled(fill, first)
              : first;
          const result = args.length === 0 ? method() : method(rows, ...rest);
          if (result === target) return receiver;
          return typeof result === "object" && result !== null && !(result instanceof Promise)
            ? wrap(result, next)
            : result;
        };
      },
    }) as B;

  return {
    /** `db`, for the app's own tables. */
    db: <Db extends object>(db: Db): Db => wrap(db),
    /** A table as this handle's database holds it. */
    // SAFETY: the twin has the table's own keys and column names; a body reads it as the table
    table: <T extends Table>(source: T): T => local(source) as T,
  };
}

/* oxlint-enable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-get, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening, typescript/no-unsafe-return */
