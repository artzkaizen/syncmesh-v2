import type { Principal, ValidatorSchema } from "@syncmesh/engine";
import type { PartitionKey, TableName } from "@syncmesh/kernel";
import type { AllowBlock } from "@syncmesh/policy";
import type { Compiled, SqlDialect } from "@syncmesh/storage";
import type { SQL } from "drizzle-orm";

import { syncedRules, type Engine } from "@syncmesh/engine";
import { partitionId, partitionIds, partitionKind } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";
import { databaseName, type Table as SchemaTable } from "@syncmesh/schema";
import {
  columnSql,
  compileField,
  compileRead,
  relationSql,
  sqlIdentifier,
} from "@syncmesh/storage";
import { getColumns, sql, type Column, type Table } from "drizzle-orm";

/** A compiled predicate as a Drizzle fragment: raw text between the `?`s, each param bound by Drizzle for its dialect. */
const fragment = ({ sql: text, params }: Compiled): SQL => {
  const pieces = text.split("?");
  const chunks: SQL[] = [];
  pieces.forEach((piece, i) => {
    chunks.push(sql.raw(piece));
    if (i < params.length) chunks.push(sql`${params[i]}`);
  });
  return sql.join(chunks);
};

/** One column's read rule: the policy node `compileField` takes. */
type FieldRule = Parameters<typeof compileField>[2];

/**
 * What a scoped read needs of a schema: validation's view of it, plus each table's field rules
 * (E06, D40) — which only a read honours, so validation never names them.
 */
export interface ReadSchema extends ValidatorSchema {
  readonly entries: readonly (ValidatorSchema["entries"][number] & {
    readonly fields?: Readonly<Record<string, FieldRule>>;
  })[];
}

export interface ReadScope {
  readonly check?: () => void;
  readonly schema: ReadSchema;
  readonly dialect: SqlDialect;
  readonly partition?: PartitionKey;
  readonly actor?: Principal;
  /** The rules the partition publishes for a table, in place of the app's own. */
  readonly published?: (
    table: TableName,
    partition: PartitionKey | undefined,
  ) => AllowBlock | undefined;
}

/** A face's read scope from its deps, without carrying absent keys. */
export const readScope = (
  dialect: SqlDialect,
  deps: {
    readonly schema: ReadSchema;
    readonly check?: (() => void) | undefined;
    readonly engine?: Engine;
    readonly partition?: PartitionKey;
    readonly actor?: Principal;
  },
): ReadScope => {
  const { schema, engine, partition, check, actor } = deps;
  return {
    schema,
    dialect,
    ...omitUndefined({ check, partition, actor }),
    // asked of the row each time a statement is built: rules published while a handle is open
    // bind its next read, as they bind its next write
    ...(engine !== undefined && {
      published: (table, about) => syncedRules(table, about, engine.row),
    }),
  };
};

const equalTo = (column: string, id: string): SQL => sql`${sql.raw(sqlIdentifier(column))} = ${id}`;
const allOf = (parts: readonly SQL[]): SQL =>
  sql.join(
    parts.map((part) => sql`(${part})`),
    sql` AND `,
  );

/**
 * A table's rows of one partition: the hidden column holds the whole key, the app's own columns
 * the ids. A partition holds the tables of the ones within it too, so asked about an
 * organization, a table of its workspaces is pinned by its organization alone. A table of any
 * other kind has no row of this one; a table placed by another's rows has the ones that point at
 * a row of this partition; and a table with no partition column has one instance, so
 * nothing to pin.
 */
export const partitionPin = (
  table: Pick<SchemaTable, "partitionColumn"> | undefined,
  partition: PartitionKey,
  dialect: SqlDialect,
): SQL | undefined => {
  const own = table?.partitionColumn;
  if (own === undefined) return sql`"_partition" = ${String(partition)}`;
  if (own === false) return undefined;
  if ("through" in own) {
    // the rows that point at a row of the partition: its own columns are the inner query's to name
    const { through, column, name } = own;
    const pin = partitionPin(through, partition, dialect);
    const key = columnSql(through, through.columnNames[through.primaryKey] ?? column);
    return pin === undefined
      ? undefined
      : sql`${sql.raw(sqlIdentifier(name))} IN (SELECT ${sql.raw(key)} FROM ${sql.raw(relationSql(through, dialect))} WHERE ${pin})`;
  }
  const { outer = [] } = own;
  const kinds = [...outer, own];
  const depth = kinds.findIndex(({ kind }) => kind === partitionKind(partition));
  if (depth === -1) return sql`1 = 0`;
  const ids = outer.length === 0 ? [partitionId(partition)] : partitionIds(partition);
  return allOf(kinds.slice(0, depth + 1).map(({ name }, at) => equalTo(name, ids[at] ?? "")));
};

/** Whether a table's rows are in partitions within the one asked about, and not in it itself. */
const isNested = (
  table: Pick<SchemaTable, "partitionColumn"> | undefined,
  partition: PartitionKey | undefined,
): boolean => {
  const own = table?.partitionColumn;
  if (own === undefined || own === false || partition === undefined) return false;
  if ("through" in own) return isNested(own.through, partition);
  return own.outer?.some(({ kind }) => kind === partitionKind(partition)) === true;
};

/**
 * What an actor may read of a table whose rows are in several partitions of the one asked about:
 * each partition's rows by the role they hold in that one, and no row of a partition they are
 * not in.
 */
const readAcross = (
  actor: Principal,
  kind: string,
  ruled: (partition: PartitionKey | undefined, as: Principal) => SQL,
  pin: (partition: PartitionKey) => SQL | undefined,
): SQL => {
  const { exact = [], covers = [] } = actor.nested ?? {};
  const named = exact.flatMap(([partition, as]) => {
    const pinned = partitionKind(partition) === kind ? pin(partition) : undefined;
    return pinned === undefined ? [] : [{ pinned, rows: allOf([pinned, ruled(partition, as)]) }];
  });
  const cover = covers.find(([of]) => of === kind)?.[1];
  const parts = named.map(({ rows }) => rows);
  if (cover !== undefined)
    parts.push(
      allOf([ruled(undefined, cover), ...named.map(({ pinned }) => sql`NOT (${pinned})`)]),
    );
  return parts.length === 0
    ? sql`1 = 0`
    : sql.join(
        parts.map((part) => sql`(${part})`),
        sql` OR `,
      );
};

/** The `WHERE` a source carries: the actor's `read` rule and the pin, or nothing to filter. */
export const readPredicate = (name: string, scope: ReadScope): SQL => {
  const { schema, dialect, partition, actor } = scope;
  const entry = schema.entries.find((e) => databaseName(e.table, dialect) === name);
  scope.check?.();
  if (scope.check && (!partition || !entry || entry.partition !== partitionKind(partition)))
    throw new RangeError("Table outside workspace");
  const filters: SQL[] = [];
  if (actor !== undefined && entry !== undefined) {
    // SAFETY: kindRoles is typed by the manifest's own kinds; this entry's partition is one of them
    const roles = schema.kindRoles(entry.partition as never);
    const ruled = (about: PartitionKey | undefined, as: Principal): SQL => {
      const allow = scope.published?.(entry.table.name, about) ?? entry.allow;
      return fragment(compileRead(entry.table, roles, allow, as, { dialect }));
    };
    filters.push(
      isNested(entry.table, partition)
        ? readAcross(actor, entry.partition, ruled, (each) =>
            partitionPin(entry.table, each, dialect),
          )
        : ruled(partition, actor),
    );
  }
  if (partition !== undefined) {
    const pin = partitionPin(entry?.table, partition, dialect);
    if (pin !== undefined) filters.push(pin);
  }
  if (filters.length === 0) return dialect === "postgres" ? sql`TRUE` : sql`1`;
  return allOf(filters);
};

/**
 * The columns a source selects, when its table rules any of them (E06, D40): the table's own,
 * with each ruled column behind its rule — `CASE WHEN rule THEN column ELSE NULL END`, aliased to
 * the column's own name and decoded as the column, so a caller the rule refuses reads `null`
 * there and every other column exactly as before. `undefined` selects the table as it is.
 *
 * Applied wherever a source is scoped, on both dialects. On the server that answers a query over
 * a caller's grant it keeps the value from ever crossing; on a device that syncs the partition the
 * value is already in its log, and the `null` is cosmetic — which D40 says, in those words.
 */
export const readColumns = (
  name: string,
  table: Table,
  scope: ReadScope,
): Readonly<Record<string, Column | SQL.Aliased>> | undefined => {
  const { schema, dialect, actor } = scope;
  const entry = schema.entries.find((e) => databaseName(e.table, dialect) === name);
  const fields = entry?.fields;
  if (actor === undefined || entry === undefined || fields === undefined) return undefined;
  // SAFETY: kindRoles is typed by the manifest's own kinds; this entry's partition is one of them
  const roles = schema.kindRoles(entry.partition as never);
  /** The syncmesh column key a Drizzle column answers to, by its SQL name or its key. */
  const ruleOf = (jsKey: string, column: Column) =>
    Object.entries(fields).find(
      ([key]) => String(entry.table.columnNames[key] ?? key) === column.name || key === jsKey,
    )?.[1];
  return Object.fromEntries(
    Object.entries(getColumns(table)).map(([jsKey, column]): [string, Column | SQL.Aliased] => {
      const rule = ruleOf(jsKey, column);
      if (rule === undefined) return [jsKey, column];
      const allowed = fragment(compileField(entry.table, roles, rule, actor, { dialect }));
      const guarded = sql`CASE WHEN ${allowed} THEN ${column} ELSE NULL END`
        .mapWith(column)
        .as(column.name);
      return [jsKey, guarded];
    }),
  );
};
