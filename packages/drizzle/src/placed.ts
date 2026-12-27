import type { PartitionKey } from "@syncmesh/kernel";
import type { SqlDialect } from "@syncmesh/storage";
import type { SQL } from "drizzle-orm";

import { WrongPartition } from "@syncmesh/engine";
import { partitionId, partitionIds, partitionKind } from "@syncmesh/kernel";
import { databaseName } from "@syncmesh/schema";
import { Table, and, eq, getColumns, is, sql } from "drizzle-orm";

import type { ReadSchema } from "./read.js";

import { refuseRawReads } from "./raw-sql.js";
import { partitionPin } from "./read.js";
import { createStatusWriter, type StatusPlace } from "./row-status.js";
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

/** The verbs that name the table a write is of. */
const WRITES = new Set<string | symbol>(["insert", "update", "delete"]);

/** The steps whose answer is an update or a delete that would reach every row as it stands. */
const CHOOSES = new Set<string | symbol>(["delete", "set"]);

/** Whether a callback was handed a builder of Drizzle's own: something a query is built on. */
const isBuilder = (value: unknown): value is object =>
  typeof value === "object" &&
  value !== null &&
  "select" in value &&
  typeof value.select === "function";

/** A filter held to the rows of one partition too, where the write it filters is. */
const within = (pin: SQL | undefined, filter: unknown): unknown =>
  // SAFETY: a filter is SQL: Drizzle takes nothing else at an update's or a delete's `where`
  pin === undefined ? filter : and(pin, filter as SQL | undefined);

/** What a handle is about, for the tables that are the app's own Drizzle tables. */
export interface PlacedDeps {
  readonly schema: ReadSchema;
  readonly dialect: SqlDialect;
  /** The partition the handle writes under and reads from; absent for a handle about none. */
  readonly partition: PartitionKey | undefined;
  /** Where the ledger a row's status is read from is; a device's, beside its rows, when absent. */
  readonly status?: StatusPlace;
}

/** The verbs a selection of columns is handed to. */
const SELECTS = new Set<string | symbol>(["select", "selectDistinct"]);

/** The columns of a table a write is held to one partition by, each with the id it holds. */
interface Filling {
  readonly table: string;
  readonly ids: readonly (readonly [key: string, id: string])[];
  /** The rows of the partition, as a condition: what an update or a delete is limited to. */
  readonly pin: SQL;
}

/** An update or a delete before it runs: the part of Drizzle's builder that says which rows. */
interface Limiting {
  where(rows: SQL | undefined): object;
}

/**
 * What a handle does for tables declared as the app's own Drizzle tables, or `undefined` for a
 * schema with none, whose handle is Drizzle's as it is.
 *
 * - `db`: an insert is given the id of the handle's partition in the table's column for it, and
 *   one that names another partition's id is refused with `WrongPartition`. An update or a delete
 *   reaches the partition's own rows and no others, whatever its `where` says. SQL written by hand
 *   is taken only as an expression over columns and bound values ({@link refuseRawReads}).
 * - `whole`: the same filling, with raw SQL taken as written. It is what a body on the server is
 *   handed as `database`, which is limited to nothing.
 * - On a device, a body written against the app's `pgTable` runs on SQLite: each table and
 *   column it names is the one the device holds ({@link twins}).
 */
export function placement(deps: PlacedDeps) {
  const { schema, dialect, partition } = deps;
  const tables = schema.entries.map((entry) => entry.table);
  if (!tables.some((table) => table.partitionColumn !== undefined)) return undefined;
  const statuses = createStatusWriter(schema, deps.status ?? { server: false, log: "attached" });
  const local = dialect === "sqlite" ? twins(tables) : (value: unknown) => value;

  /** The column an insert into `source` is filled in under this handle's partition, if it has one. */
  const filling = (source: unknown): Filling | undefined => {
    if (partition === undefined || !is(source, Table)) return undefined;
    const name = tableIdentity(source);
    const table = tables.find((each) => databaseName(each, dialect) === name);
    const own = table?.partitionColumn;
    if (own === undefined || own === false || own.kind !== partitionKind(partition))
      return undefined;
    if ("through" in own) {
      // it has no column to fill: which partition a row is in is said by the row it points at
      const pin = partitionPin(table, partition, dialect);
      return pin === undefined ? undefined : { table: name, ids: [], pin };
    }
    const columns = Object.entries(getColumns(source));
    const held = [...(own.outer ?? []), own].flatMap(({ name }) =>
      columns.filter(([, column]) => column.name === name),
    );
    const ids = own.outer === undefined ? [partitionId(partition)] : partitionIds(partition);
    if (held.length !== ids.length) return undefined;
    return {
      table: name,
      ids: held.map(([key], at) => [key, ids[at] ?? ""] as const),
      pin: sql.join(
        held.map(([, column], at) => eq(column, ids[at] ?? "")),
        sql` and `,
      ),
    };
  };

  /** One row of an insert with the partition's ids filled in; a row naming another is refused. */
  const filled = (fill: Filling, row: unknown) => {
    if (typeof row !== "object" || row === null) return row;
    const given = row as Record<string, unknown>;
    for (const [key, id] of fill.ids) {
      const named = given[key];
      if (typeof named === "string" && named !== id)
        throw new WrongPartition({
          table: fill.table,
          expected: String(partition),
          message: `${fill.table}.${key} holds the id of the partition a row is in, ${id} for this write; an insert does not name another (${named})`,
        });
    }
    const left = fill.ids.filter(([key]) => given[key] === undefined);
    return left.length === 0 ? row : { ...row, ...Object.fromEntries(left) };
  };

  /** What a builder method is handed, in this database's own terms: its tables, its statuses. */
  const held = (property: string | symbol, args: readonly unknown[]): readonly unknown[] =>
    (SELECTS.has(property) ? args.map(statuses) : args).map(local);

  /** Every row handed to `values`, one or a list, with the partition's id filled in. */
  const everyRow = (fill: Filling | undefined, given: unknown) => {
    if (fill === undefined) return given;
    return Array.isArray(given) ? given.map((row) => filled(fill, row)) : filled(fill, given);
  };

  /**
   * A builder as this handle answers it: its inserts filled, its tables the ones this database
   * holds. `limited` also takes raw SQL only as an expression, which is what makes it `db`.
   */
  const wrapping = (limited: boolean) => {
    /**
     * What a builder method was handed, checked, with each callback in it handed builders that
     * are checked too, and what it answers checked as if it had been passed in its place: a
     * filter written as `where(() => sql…)`, a query built inside `$with(…).as((qb) => …)`.
     */
    const guarded = (property: string | symbol, args: readonly unknown[]): readonly unknown[] => {
      if (!limited) return args;
      refuseRawReads(property, args);
      if (property === "transaction") return args;
      return args.map((arg) =>
        typeof arg !== "function"
          ? arg
          : (...given: readonly unknown[]) => {
              const answered = arg(...given.map((each) => (isBuilder(each) ? wrap(each) : each)));
              refuseRawReads("", [answered]);
              return answered;
            },
      );
    };

    const wrap = <B extends object>(builder: B, fill?: Filling): B =>
      new Proxy(builder as Builder, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          const method = value.bind(target);
          if (ENDS.has(property))
            return (...args: readonly unknown[]) => method(...guarded(property, args));
          return (...given: readonly unknown[]) => {
            const args = guarded(property, given);
            if (property === "transaction") {
              const [body, ...rest] = args;
              return method(
                typeof body === "function" ? (tx: Builder) => body(wrap(tx)) : body,
                ...rest,
              );
            }
            const [first, ...rest] = held(property, args);
            // where a write names its table; its rows arrive at `values`, or are chosen at `where`
            const next = WRITES.has(property) ? filling(first) : fill;
            const pin = limited ? next?.pin : undefined;
            const said = property === "values" ? everyRow(fill, first) : first;
            const rows = property === "where" ? within(pin, said) : said;
            const result = args.length === 0 ? method() : method(rows, ...rest);
            // held to the partition before anything else is said of it: it may never be given a `where`
            if (pin !== undefined && CHOOSES.has(property))
              // SAFETY: what `delete(table)` and `update(table).set(…)` answer is what takes a `where`
              (result as Limiting).where(pin);
            if (result === target) return receiver;
            return typeof result === "object" && result !== null && !(result instanceof Promise)
              ? wrap(result, next)
              : result;
          };
        },
      }) as B;
    return wrap;
  };
  const limited = wrapping(true);
  const whole = wrapping(false);

  return {
    /** `db`, for the app's own tables. */
    db: <Db extends object>(db: Db): Db => limited(db),
    /** The same with raw SQL taken as it is written: the whole database, limited to nothing. */
    whole: <Db extends object>(db: Db): Db => whole(db),
    /**
     * A table as this handle's database holds it, for a read that is limited to what its caller
     * may read. A table that is not the schema's has no rule to be limited by, so it is refused.
     *
     * @throws {TypeError} When `source` is not one of the schema's tables, or an alias of one.
     */
    table: <T extends Table>(source: T): T => {
      // SAFETY: the twin has the table's own keys and column names; a body reads it as the table
      const held = local(source) as T;
      const name = tableIdentity(held);
      if (!tables.some((table) => databaseName(table, dialect) === name))
        throw new TypeError(
          `db reads the schema's tables, each limited to the call's partition and to what its user may read. ${name} is not one of them, so nothing says who may read it: declare it in the schema, or read it on the server through \`database\``,
        );
      return held;
    },
  };
}

/* oxlint-enable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-get, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening, typescript/no-unsafe-return */
