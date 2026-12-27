import { panic } from "@syncmesh/result";

import type { Columns } from "./table.js";
// SAFETY: a unique symbol type can only be declared, so the registry symbol is asserted onto it
const SOURCE: unique symbol = Symbol.for("syncmesh:drizzleSource") as never;

/** The Drizzle table a set of columns was imported from, if any; the manifest refuses a mismatched key. */
export function sourceName(columns: Columns): string | undefined {
  // SAFETY: SOURCE is set only by fromDrizzle, always to the table's name
  return (columns as Columns & { readonly [SOURCE]?: string })[SOURCE];
}

export type ImportedRelation<G extends string, N extends string> = Readonly<
  Record<typeof SOURCE, `${G}.${N}`>
>;

export function bindSource(mapped: Columns, schema: string | undefined, name: string) {
  if (name.includes(".") || schema?.includes(".") || schema === "")
    panic("Drizzle schema and table names must be separate identifiers");
  const source = schema && schema !== "public" ? schema + "." + name : name;
  Object.defineProperty(mapped, SOURCE, { value: source, enumerable: false });
}
export interface DrizzleWarning {
  readonly column: string;
  readonly message: string;
}

/** The parts of a Drizzle column syncmesh reads, declared structurally so drizzle-orm is not a dependency. */
export interface DrizzleColumnLike {
  readonly _: {
    readonly data: unknown;
    readonly notNull: boolean;
    readonly isPrimaryKey: boolean;
  };
}

export interface DrizzleTableLike {
  readonly _: {
    readonly name: string;
    readonly columns: Readonly<Record<string, DrizzleColumnLike>>;
  };
}

export interface DrizzleColumnInfo {
  readonly name: string;
  readonly dataType: string;
  readonly columnType: string;
  readonly notNull: boolean;
  readonly primary: boolean;
  readonly hasDefault: boolean;
  readonly isUnique: boolean;
  readonly generated?: object;
  readonly generatedIdentity?: object;
  /** Array depth; Drizzle 1.0 keeps the element's type in `dataType` and marks an array here. */
  readonly dimensions?: number;
}

/** Drizzle keeps a table's runtime metadata under these symbols; reading them keeps drizzle-orm out of our runtime. */
interface DrizzleRuntime {
  readonly [NAME]: string;
  readonly [ALIAS]?: boolean;
  readonly [SCHEMA]?: string;
  readonly [COLUMNS]: Readonly<Record<string, DrizzleColumnInfo>>;
}
// SAFETY: a unique symbol type can only be declared, so the registry symbol is asserted onto it; the value is the registered symbol either way
const ALIAS: unique symbol = Symbol.for("drizzle:IsAlias") as never;
// SAFETY: Drizzle registers this symbol for the original schema name.
const SCHEMA: unique symbol = Symbol.for("drizzle:Schema") as never;
// SAFETY: Drizzle registers its runtime table metadata under these symbols.
const NAME: unique symbol = Symbol.for("drizzle:Name") as never;
// SAFETY: as above
const COLUMNS: unique symbol = Symbol.for("drizzle:Columns") as never;

// SAFETY: as above; the table's own callback for its indexes and constraints
const EXTRA: unique symbol = Symbol.for("drizzle:ExtraConfigBuilder") as never;
// SAFETY: as above; the columns that callback is handed
const EXTRA_COLUMNS: unique symbol = Symbol.for("drizzle:ExtraConfigColumns") as never;
// SAFETY: as above; every class of Drizzle's names itself under this
const KIND: unique symbol = Symbol.for("drizzle:entityKind") as never;

/** One thing a table's callback answered: only a `primaryKey({ columns })` is read. */
interface DrizzleConstraint {
  readonly columns?: readonly { readonly name: string }[];
  readonly constructor: { readonly [KIND]?: string };
}
interface DrizzleExtra {
  readonly [EXTRA]?: (
    columns: Readonly<Record<string, DrizzleColumnInfo>>,
  ) => readonly DrizzleConstraint[] | Readonly<Record<string, DrizzleConstraint>> | undefined;
  readonly [EXTRA_COLUMNS]?: Readonly<Record<string, DrizzleColumnInfo>>;
}

/**
 * The database names of the columns a table's `primaryKey({ columns: […] })` names, in its order;
 * nothing for a table whose key is a column's own `.primaryKey()`.
 */
export function compositeKey(drizzle: DrizzleTableLike): readonly string[] {
  // SAFETY: a Drizzle table's own symbol-keyed fields, absent on a table with no such callback
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening -- reading a foreign object's symbol-keyed runtime fields; there is no parser to run
  const extra = drizzle as unknown as DrizzleExtra;
  const said = extra[EXTRA]?.(extra[EXTRA_COLUMNS] ?? {}) ?? [];
  const key = Object.values(said).find((each) =>
    each.constructor[KIND]?.endsWith("PrimaryKeyBuilder"),
  );
  return key?.columns?.map(({ name }) => name) ?? [];
}

const isDrizzleTable = (value: DrizzleTableLike): boolean =>
  Object.getOwnPropertySymbols(value).includes(NAME);

export function readRuntime(drizzle: DrizzleTableLike) {
  if (!isDrizzleTable(drizzle)) panic("fromDrizzle: not a Drizzle table");
  // SAFETY: the drizzle:Name symbol is present, which only a Drizzle table carries; drizzle:Columns comes with it
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening -- reading a foreign object's symbol-keyed runtime fields; there is no parser to run
  const runtime = drizzle as unknown as DrizzleRuntime;
  if (runtime[ALIAS]) panic("Declare the original Drizzle table instead of a query alias");
  return { name: runtime[NAME], schema: runtime[SCHEMA], columns: runtime[COLUMNS] };
}
