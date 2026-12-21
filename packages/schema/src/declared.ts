import { panic } from "@syncmesh/result";

import type { ColumnsFromDrizzle, DrizzleTableLike, FromDrizzleOptions } from "./from-drizzle.js";
import type { TableEntry } from "./manifest.js";
import type { Partition, PlacedPartition, ReservedPartition, RolesOf } from "./partition.js";
import type { PresenceBlock, PresenceMap } from "./presence.js";
import type { GroupedSchema } from "./relations.js";
import type { AllowRules, FieldRules, Rule, Rules } from "./rules.js";
import type { Output, StandardSchemaV1 } from "./standard-schema.js";
import type { Columns, TableStorage } from "./table.js";

import { fromDrizzle } from "./from-drizzle.js";
import { everyone, isReserved, type deviceOnly } from "./partition.js";
import { entryPartition, placeTable } from "./placement.js";
import { allowBlock, ruleHandles } from "./rules.js";

/**
 * The key of the column that holds a table's partition id, where the types can name it:
 * `organizationId` for `organization`, `userId` for `personal`. `never` for `everyone` and
 * `deviceOnly`, which have no id, and for `.column(…)`, whose column Drizzle types without its key.
 */
export type PartitionKeyOf<P> = P extends PlacedPartition
  ? never
  : P extends typeof everyone | typeof deviceOnly
    ? never
    : P extends Partition<infer N, string>
      ? `${N}Id`
      : never;

/**
 * The columns of a declared table that sync: every column of the Drizzle table but the one that
 * holds its partition's id, which syncmesh fills and no rule or write names.
 */
export type DeclaredColumns<D extends DrizzleTableLike, P> = [PartitionKeyOf<P>] extends [never]
  ? ColumnsFromDrizzle<D>
  : Omit<ColumnsFromDrizzle<D>, PartitionKeyOf<P>>;

/** What every table entry may say, whatever partition it is in. */
interface DeclaredBase<D extends DrizzleTableLike> {
  /** The Drizzle table. */
  readonly table: D;
  /** Per column: `"max"`, `"min"`, `"counter"`, or a document adapter. Absent, the last write wins. */
  readonly merge?: FromDrizzleOptions<D>["merge"];
  /** The server keeps the table and serves pages of it; devices hold no copy. */
  readonly window?: true;
  /** Still read from other devices, refused for new writes. */
  readonly retired?: true;
}

/** The rules of a table in a declared partition: required, and typed to its roles and columns. */
interface DeclaredRules<C extends Columns, R extends string, U> {
  readonly allow: AllowRules<C, R, U>;
  /** Per column, who may read its value where the server serves rows. */
  readonly fields?: FieldRules<C, R, U>;
  readonly visibility?: undefined;
}

/** A table in `everyone`, `personal` or `deviceOnly`: what the partition is *is* its rule. */
interface ReservedRules {
  readonly allow?: undefined;
  readonly fields?: undefined;
  /** `"server"`: the server decides which rows reach which device. Only in `everyone`. */
  readonly visibility?: "server";
}

/**
 * One table of a schema: the Drizzle table, the partition its rows live in, and who may do what.
 * The table has a column named `<partition>Id` that holds the partition's id, or says which
 * column does with `partition: organization.column(notes.org)`.
 *
 * @example
 * notes: {
 *   table: notes,
 *   partition: organization,
 *   allow: ({ user, row, and, eq }) => ({
 *     read: user.role("member"),
 *     write: and(user.role("member"), eq(row.authorId, user.id)),
 *   }),
 * }
 */
export type DeclaredTable<D extends DrizzleTableLike, P extends Partition, U> = DeclaredBase<D> & {
  readonly partition: P;
} & (P extends ReservedPartition
    ? ReservedRules
    : DeclaredRules<DeclaredColumns<D, P>, RolesOf<P>, U>);

export type DrizzleTables = Readonly<Record<string, DrizzleTableLike>>;
export type TablePartitions = Readonly<Record<string, Partition>>;

/** What a user schema says is known about a user; nothing when the schema declares none. */
export type UserFields<U> = U extends StandardSchemaV1 ? Output<U> : unknown;

/**
 * A schema as an app declares it: what is known about a user, and each table with its partition
 * and rules. `D` is each entry's Drizzle table and `P` its partition, inferred apart so every
 * `allow` is typed to its own table's columns and its own partition's roles.
 */
export interface SchemaDeclaration<
  D extends DrizzleTables,
  P extends TablePartitions,
  U extends StandardSchemaV1 | undefined,
  PC extends PresenceMap,
> {
  /** What the server vouches for about whoever is acting, beside their id and role. */
  readonly user?: U;
  readonly tables: {
    readonly [K in keyof D]: DeclaredTable<D[K], K extends keyof P ? P[K] : never, UserFields<U>>;
  } & { readonly [K in keyof P]: { readonly partition: P[K] } };
  readonly presence?: PresenceBlock<PC>;
  /** Stamped on every event; raised whenever the shape changes, and changes are additive only. */
  readonly version?: number;
  /** Names of tables once declared. */
  readonly dropped?: readonly string[];
}

/** What {@link SchemaDeclaration} builds: the schema, carrying what it declared about a user. */
export type DeclaredSchema<
  D extends DrizzleTables,
  P extends TablePartitions,
  U extends StandardSchemaV1 | undefined,
  PC extends PresenceMap,
> = GroupedSchema<
  { readonly [K in keyof D]: DeclaredColumns<D[K], K extends keyof P ? P[K] : never> },
  {},
  PC
> & {
  readonly user: U;
};

/** The loose view of one declared entry the conversion reads; the overload types each one. */
export interface AnyDeclaredTable {
  readonly table: DrizzleTableLike;
  readonly partition: Partition;
  readonly allow?: ((handles: never) => Rules) | undefined;
  readonly fields?: ((handles: never) => Readonly<Record<string, Rule | undefined>>) | undefined;
  readonly merge?: object | undefined;
  readonly visibility?: "server" | undefined;
  readonly window?: true | undefined;
  readonly retired?: true | undefined;
}

/** Whether a manifest entry is written in the `{ table, partition, allow }` form. */
export const isDeclaredTable = (entry: TableEntry | AnyDeclaredTable): entry is AnyDeclaredTable =>
  "table" in entry;

/** A declared entry as the manifest reads it, and where its table's rows are stored. */
export interface ManifestTable {
  readonly entry: TableEntry;
  readonly storage: TableStorage;
}

/**
 * A declared entry as the manifest's own entry: the table's columns by the frozen mapping, less
 * the one that holds its partition's id, and its rules as the data the engine evaluates.
 */
export function manifestEntry(name: string, declared: AnyDeclaredTable): ManifestTable {
  const mapping = {};
  if (declared.merge !== undefined) Object.assign(mapping, { merge: declared.merge });
  // `merge` was typed against this table's columns by the overload that accepted it
  const every = fromDrizzle(declared.table, mapping);
  const partition = entryPartition(declared.partition);
  if (declared.visibility === "server" && partition !== everyone)
    panic(`${name}: visibility "server" is for a table in the partition \`everyone\``);
  const placed = placeTable(name, declared.table, declared.partition, every);
  const { columns, storage } = placed;
  const served = declared.window === true ? ({ sync: "window" } as const) : {};
  const retired = declared.retired === true ? ({ retired: true } as const) : {};
  if (declared.visibility === "server")
    return { entry: { columns, visibility: "authority", ...retired }, storage };
  const { allow, fields } = declared;
  const options = { ...served, ...retired };
  if (isReserved(partition)) {
    if (allow !== undefined) panic(`${name}: a table in a reserved partition takes no allow rule`);
    return { entry: { columns, partition, ...options }, storage };
  }
  if (allow === undefined) panic(`${name}: a table in a declared partition needs an allow rule`);
  const handles = ruleHandles(Object.keys(columns));
  const held = placed.partitionKey;
  if (held !== undefined)
    Object.defineProperty(handles.row, held, {
      get: () =>
        panic(
          `${name}: row.${held} holds the partition's id, which no rule reads: user.role(…) is already about the row's partition`,
        ),
    });
  // SAFETY: the handles carry every column and answer every user field by name; the entry's own
  // type parameters, checked where it was written, are what the callbacks were typed against
  const judged = handles as never;
  const ruled = { columns, partition, ...options, allow: () => allowBlock(allow(judged)) };
  return {
    entry: fields === undefined ? ruled : { ...ruled, fields: () => fields(judged) },
    storage,
  };
}
