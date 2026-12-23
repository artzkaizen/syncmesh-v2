import type {
  DrizzleColumnInfo,
  DrizzleColumnLike,
  DrizzleTableLike,
  DrizzleWarning,
} from "./drizzle-source.js";
export type { DrizzleColumnLike, DrizzleTableLike, DrizzleWarning } from "./drizzle-source.js";
import type { StrategyName } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import { panic } from "@syncmesh/result";

import type { AppValue } from "./convert.js";
import type { DocumentAdapter } from "./documents.js";
import type {
  DrizzleEntry,
  DrizzleTableInKind,
  DrizzleTableOptions,
  DrizzleTableReserved,
} from "./drizzle-options.js";
import type { Columns } from "./table.js";

import {
  columnFromDef,
  mergeDef,
  type Column,
  type ColumnDef,
  type ColumnKind,
  type MergeFor,
  type Value,
} from "./column.js";
import { readRuntime, bindSource, compositeKey, type ImportedRelation } from "./drizzle-source.js";

/**
 * Whether a Drizzle table names its key in its types. SQLite and MySQL columns still carry
 * `isPrimaryKey: true`; pg-core 1.0 types every built column `isPrimaryKey: false`, so a
 * Postgres table's key is known only at runtime.
 */
type KeyTyped<D extends DrizzleTableLike> =
  true extends D["_"]["columns"][keyof D["_"]["columns"]]["_"]["isPrimaryKey"] ? true : false;

/**
 * A column's key flag. Where the table does not type its key, every non-null column is a
 * candidate (`boolean`), so the table's `primaryKey` types as their union rather than `never`;
 * `fromDrizzle` still finds the one real key at runtime and refuses anything else.
 */
type KeyFlag<D extends DrizzleTableLike, C extends DrizzleColumnLike> =
  KeyTyped<D> extends true
    ? C["_"]["isPrimaryKey"]
    : C["_"]["notNull"] extends true
      ? boolean
      : false;

export type ColumnsFromDrizzle<D extends DrizzleTableLike> = (D["_"] extends {
  schema: infer G extends string;
}
  ? ImportedRelation<G, D["_"]["name"]>
  : unknown) & {
  readonly [K in keyof D["_"]["columns"] & string]: Column<
    DrizzleValue<D["_"]["columns"][K]>,
    D["_"]["columns"][K]["_"]["isPrimaryKey"] extends true
      ? false
      : D["_"]["columns"][K]["_"]["notNull"] extends true
        ? false
        : true,
    KeyFlag<D, D["_"]["columns"][K]>
  >;
};

type DrizzleValue<C extends DrizzleColumnLike> = C["_"]["data"] extends Date
  ? Temporal.Instant
  : C["_"]["data"];

export interface FromDrizzleOptions<D extends DrizzleTableLike> {
  /**
   * Merge rules for an imported table, typed against its columns like `t.integer({ merge })` is.
   * A byte column (`bytea()`, `blob({ mode: "buffer" })`) may name a document adapter instead.
   */
  readonly merge?: {
    readonly [K in keyof ColumnsFromDrizzle<D>]?: MergeFor<
      NonNullable<Value<ColumnsFromDrizzle<D>[K]>>
    >;
  };
  readonly onWarn?: (warning: DrizzleWarning) => void;
  /**
   * Only the server writes the table, so it may have what two offline devices could not agree on:
   * a serial key, and `numeric`, which travels as its exact text.
   */
  readonly byServer?: boolean;
  /**
   * Columns to mark retired (D31), as `t.text().nullable().retired()` marks one: still declared
   * and read, still folded from older builds, refused for this device's own writes.
   */
  readonly retire?: readonly (keyof ColumnsFromDrizzle<D> & string)[];
}

/**
 * The frozen mapping: Drizzle `dataType` as the base, `columnType` only where the base is ambiguous.
 * It determines wire bytes, so changing an entry invalidates every existing log.
 *
 * The bases are the names Drizzle 0.45 used (`number`, `date`, `json`, `buffer`, …). Drizzle 1.0
 * spells `dataType` as `"<type> <constraint>"` — `"number int32"`, `"object date"`, `"string uuid"`
 * — and {@link frozenBase} reads the old base back out of it, so no entry moved in the upgrade.
 */
const INTEGER_TYPES = new Set([
  "PgSerial",
  "PgBigSerial53",
  "PgSmallSerial",
  "PgInteger",
  "PgSmallInt",
  "PgBigInt53",
  "SQLiteInteger",
  "MySqlInt",
  "MySqlBigInt53",
]);
const FLOAT_TYPES = new Set([
  "PgReal",
  "PgDoublePrecision",
  "SQLiteReal",
  "MySqlReal",
  "MySqlDouble",
  "MySqlFloat",
]);
const REFUSED = {
  PgSerial:
    'serial has no value to sync: two offline devices cannot both be given the next number. Use t.uuid(), or say writes: "server" where only the server writes the table',
  PgBigSerial53:
    'bigserial has no value to sync. Use t.uuid(), or say writes: "server" where only the server writes the table',
  PgSmallSerial:
    'smallserial has no value to sync. Use t.uuid(), or say writes: "server" where only the server writes the table',
  PgNumeric:
    'unbounded numeric has no exact JavaScript representation; use integer, real, or text, or say writes: "server" where only the server writes the table',
  MySqlDecimal:
    'decimal has no exact JavaScript representation; use integer, real, or text, or say writes: "server" where only the server writes the table',
} satisfies Readonly<Record<string, string>>;

const isRefused = (columnType: string): columnType is keyof typeof REFUSED => columnType in REFUSED;

/**
 * The 0.45 base of a Drizzle 1.0 `dataType`. The type word is the base, except `object`, which 0.45
 * named by what the object held: a date, a buffer, or JSON — the geometric objects were JSON then.
 * Anything else stays as written and falls through to the refusal.
 */
function frozenBase(dataType: string): string {
  const [type = dataType, constraint] = dataType.split(" ");
  if (type !== "object") return type;
  switch (constraint) {
    case "date":
    case "buffer":
    case "json":
      return constraint;
    case "point":
    case "line":
    case "geometry":
      return "json";
    default:
      return dataType;
  }
}

/** Refuses a column whose value the database alone works out, and one that holds an array. */
function refuseUnsynced(info: DrizzleColumnInfo): void {
  if (info.generated !== undefined || info.generatedIdentity !== undefined)
    panic(`${info.name}: generated columns have no value to sync`);
  if ((info.dimensions ?? 0) > 0)
    panic(`${info.name}: array (${info.columnType}[]) is not in the frozen mapping`);
}

function columnKind(info: DrizzleColumnInfo, byServer: boolean): ColumnKind {
  // one writer: the database gives the number, and an exact number travels as the text it is
  if (!byServer && isRefused(info.columnType)) panic(`${info.name}: ${REFUSED[info.columnType]}`);
  refuseUnsynced(info);
  switch (frozenBase(info.dataType)) {
    case "string":
      return info.columnType === "PgUUID" ? "uuid" : "text";
    case "number":
      if (INTEGER_TYPES.has(info.columnType)) return "integer";
      if (FLOAT_TYPES.has(info.columnType)) return "float";
      return panic(`${info.name}: number column ${info.columnType} is not in the frozen mapping`);
    case "boolean":
      return "boolean";
    case "date":
      return "timestamp";
    case "json":
      return "json";
    case "buffer":
      return "blob";
    default:
      return panic(
        `${info.name}: ${info.dataType} (${info.columnType}) is not in the frozen mapping`,
      );
  }
}

function drizzleDef(
  info: DrizzleColumnInfo,
  merge: StrategyName | DocumentAdapter | undefined,
  warn: (message: string) => void,
  byServer: boolean,
  inKey: boolean,
): ColumnDef {
  const kind = columnKind(info, byServer);
  const def: ColumnDef = {
    kind,
    nullable: !info.primary && !inKey && !info.notNull,
    primaryKey: info.primary || inKey,
    unique: info.isUnique,
  };
  if (info.isUnique)
    warn("unique() cannot be enforced across offline devices; two of them can both insert it");
  if (kind === "timestamp")
    warn("Drizzle hands back a Date; syncmesh carries epoch ms and hands back a Temporal.Instant");
  if (info.hasDefault)
    warn(
      def.nullable
        ? "defaults do not sync: an omitted column reads as null, never the default"
        : "defaults do not sync: every peer must see the inserted value, so the column is required",
    );
  return { ...def, ...mergeDef(merge) };
}

/**
 * The column syncmesh keeps on every synced table: the partition a row belongs to. On Postgres
 * the app's own migrations create it (`syncedColumns()` from `@syncmesh/drizzle`).
 */
export const PARTITION_COLUMN = "_partition";

/** Refuses a key a device could not write a row under, and a table with none. */
function checkKey(
  { name, columns }: ReturnType<typeof readRuntime>,
  several: readonly string[],
  byServer: boolean,
): void {
  if (several.length > 1 && !byServer)
    panic(
      `${name}: its key is of several columns (${several.join(", ")}), and a device writes a row under one it makes itself. Use t.uuid(), or say writes: "server" where only the server writes the table`,
    );
  const primary = Object.values(columns).filter((column) => column.primary);
  if (primary.length !== 1 && several.length === 0)
    panic(
      `${name}: syncmesh needs one primary-key column, or primaryKey({ columns }) on a table only the server writes; found ${primary.length}`,
    );
}

/** One definition: a Drizzle table's columns with the frozen type mapping. Refusals throw; the rest warns. */
export function fromDrizzle<const D extends DrizzleTableLike>(
  drizzle: D,
  options: FromDrizzleOptions<D> = {},
): ColumnsFromDrizzle<D> {
  const runtime = readRuntime(drizzle);
  const rules: Readonly<Record<string, StrategyName | DocumentAdapter | undefined>> =
    options.merge ?? {};
  const mapped: Record<string, Column<AppValue, boolean, boolean>> = {};
  const several = compositeKey(drizzle);
  for (const [key, info] of Object.entries(runtime.columns)) {
    // the mesh's own column, declared on the table so the app's migrations keep it: not app data
    if (key === PARTITION_COLUMN) continue;
    const def = drizzleDef(
      info,
      rules[key],
      (message) => options.onWarn?.({ column: key, message }),
      options.byServer === true,
      several.includes(info.name),
    );
    mapped[key] = columnFromDef(
      options.retire?.includes(key) === true ? { ...def, retired: true } : def,
    );
  }
  for (const key of options.retire ?? [])
    if (!(key in mapped))
      panic(`${runtime.name}.${key}: retire names a column the table does not have`);
  for (const key of Object.keys(rules))
    if (!(key in mapped))
      panic(`${runtime.name}.${key}: merge names a column the table does not have`);
  checkKey(runtime, several, options.byServer === true);
  bindSource(mapped, runtime.schema, runtime.name);
  // SAFETY: mapped has one entry per Drizzle column, built by the frozen mapping that ColumnsFromDrizzle mirrors
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening -- the runtime record is shaped by the same mapping the type describes; TypeScript cannot relate them
  return mapped as Columns as ColumnsFromDrizzle<D>;
}

/**
 * A Drizzle table's manifest entry: the derived columns, where its rows live, and who may do what.
 *
 * ```ts
 * products: drizzleTable(products, {
 *   partition: shop,
 *   merge: { stock: "counter" },
 *   allow: ({ role }) => ({ read: role("viewer"), $default: role("editor") }),
 * }),
 * notes: drizzleTable(notes, {
 *   partition: workspace,
 *   merge: { content: loro },
 *   derive: { title: from("content", (d: LoroDoc) => d.getText("title").toString()) },
 *   allow: ({ role }) => ({ $default: role("editor") }),
 * }),
 * ```
 *
 * **The wrapper names its ORM, so there is no second declaration to drift from it**, and it is a
 * function, so it can infer what a manifest's mapped type cannot: the kind `partition` names.
 * `role()` is typed against that kind's own ladder — `role("viewer")` on a table whose kind has no
 * `viewer` does not compile — where the spread form (`{ ...drizzleTable(products), partition,
 * allow }`) checks it against every ladder the manifest declares, or any string under the value
 * form. A reserved kind (`global`, `user`, `local`) takes no `allow`; a declared kind requires one.
 *
 * Called with the derivation options alone it returns `{ columns }`, for an entry that overrides a
 * derived column by name before spreading it in.
 */
export function drizzleTable<const D extends DrizzleTableLike>(
  drizzle: D,
  options: DrizzleTableReserved<D>,
): DrizzleEntry<D> & Pick<DrizzleTableReserved<D>, "partition" | "derive" | "sync" | "retired">;
export function drizzleTable<const D extends DrizzleTableLike, N extends string, R extends string>(
  drizzle: D,
  options: DrizzleTableInKind<D, N, R>,
): DrizzleEntry<D> &
  Pick<
    DrizzleTableInKind<D, N, R>,
    "partition" | "allow" | "fields" | "derive" | "sync" | "retired"
  >;
// the derivation-only form stays last: it is all-optional, so a literal that also names `merge` or
// `onWarn` survives the first overload pass, and `allow` would be typed by it — as `any` — before
// the kind form is tried
export function drizzleTable<const D extends DrizzleTableLike>(
  drizzle: D,
  options?: FromDrizzleOptions<D>,
): DrizzleEntry<D>;
export function drizzleTable<const D extends DrizzleTableLike>(
  drizzle: D,
  options: DrizzleTableOptions<D> = {},
) {
  const { partition, allow, fields, derive, sync, retired, ...mapping } = options;
  const columns = fromDrizzle(drizzle, mapping);
  if (partition === undefined) return { columns };
  const ruled = allow === undefined ? { columns, partition } : { columns, partition, allow };
  const fielded = fields === undefined ? ruled : { ...ruled, fields };
  const entry = derive === undefined ? fielded : { ...fielded, derive };
  const served = sync === undefined ? entry : { ...entry, sync };
  return retired === true ? { ...served, retired } : served;
}
