import { panic } from "@syncmesh/result";

import type { OwnOf, SchemaAbilities, TableAbilities } from "./abilities.js";
import type { ActionInputs, ActionPartitions, ActionsOf, DeclaredActions } from "./actions.js";
import type { FileRules } from "./files.js";
import type { Follows } from "./follows.js";
import type { ColumnsFromDrizzle, DrizzleTableLike, FromDrizzleOptions } from "./from-drizzle.js";
import type { TableEntry } from "./manifest.js";
import type {
  OuterOf,
  Partition,
  PlacedPartition,
  ReservedPartition,
  RolesOf,
  ThroughPartition,
} from "./partition.js";
import type { PresenceBlock, PresenceMap } from "./presence.js";
import type { GroupedSchema } from "./relations.js";
import type { AllowRules, CheckRule, FieldRules, Rule, RuleHandles, Rules } from "./rule-types.js";
import type { Output, StandardSchemaV1 } from "./standard-schema.js";
import type { Columns, TableStorage } from "./table.js";
import type { UserData, WrittenUserData } from "./user-data.js";

import { tableFiles } from "./files.js";
import { fromDrizzle } from "./from-drizzle.js";
import { checkHiding, isGated } from "./hiding.js";
import { everyone, isReserved, type deviceOnly } from "./partition.js";
import { entryPartition, placeTable } from "./placement.js";
import { OPERATORS, allowBlock, boundRule, checkHandles, grantedAs, ruleHandles } from "./rules.js";
import { userData } from "./user-data.js";

/**
 * The key of the column that holds a table's partition id, where the types can name it:
 * `organizationId` for `organization`, `userId` for `personal`. `never` for `everyone` and
 * `deviceOnly`, which have no id, for `.through(…)`, whose table names none, and for `.column(…)`,
 * whose column Drizzle types without its key.
 */
export type PartitionKeyOf<P> = P extends PlacedPartition | ThroughPartition
  ? never
  : P extends typeof everyone | typeof deviceOnly
    ? never
    : P extends Partition<infer N, string, infer O>
      ? `${N | O}Id`
      : never;

/**
 * The columns of a declared table that sync: every column of the Drizzle table but the one that
 * holds its partition's id, which syncmesh fills and no rule or write names.
 */
export type DeclaredColumns<D extends DrizzleTableLike, P> = [PartitionKeyOf<P>] extends [never]
  ? ColumnsFromDrizzle<D>
  : Omit<ColumnsFromDrizzle<D>, PartitionKeyOf<P>>;

/** What every table entry may say, whatever partition it is in. */
interface DeclaredBase<D extends DrizzleTableLike, P> {
  /** The Drizzle table. */
  readonly table: D;
  /** Per column: `"max"`, `"min"`, `"counter"`, or a document adapter. Absent, the last write wins. */
  readonly merge?: FromDrizzleOptions<D>["merge"];
  /** The server keeps the table and serves pages of it; devices hold no copy. */
  readonly window?: true;
  /** Still read from other devices, refused for new writes. */
  readonly retired?: true;
  /**
   * What is true of every row, whoever writes it, the server included. Judged on every device.
   *
   * @example
   * check: ({ row, and, eq, gte, add }) =>
   *   and(gte(row.net, 0), eq(row.total, add(row.net, row.tax))),
   */
  readonly check?: CheckRule<DeclaredColumns<D, P>>;
  /** The name this table had, while roles kept in the app's database still name its abilities by it. */
  readonly formerly?: string;
  /**
   * What becomes of other code's plain SQL here: `"sync"` signs it and sends it to every device in
   * about a second, `"refuse"` fails it. Absent, `"sync"` only where the server alone writes.
   */
  readonly sqlWrites?: "sync" | "refuse";
  /**
   * Which rows are one user's, and which of a row's columns: what `server.export({ user })` hands
   * back and `server.erase({ user })` takes away. With `clear` the row stays and those columns
   * take the value given.
   *
   * @example
   * userData: ({ row, subject, eq }) => ({ where: eq(row.authorId, subject.id) })
   */
  readonly userData?: UserData<DeclaredColumns<D, P>>;
  /**
   * Which columns hold a file, as JSON of a `FileRef`, and what each takes. Its bytes go beside the row.
   *
   * @example
   * files: { photo: { maxBytes: 20 * MB, accept: ["image/*"] } }
   */
  readonly files?: { readonly [K in keyof DeclaredColumns<D, P> & string]?: FileRules };
  /**
   * The row these rows belong with: a block with its page. Deleting, erasing or moving the one
   * takes the others with it, on every device, as part of that one change.
   *
   * @example
   * follows: { table: pages, column: blocks.pageId }
   */
  readonly follows?: Follows;
}

/** The rules of a table in a declared partition: required, and typed to its roles and columns. */
interface DeclaredRules<
  C extends Columns,
  R extends string,
  U,
  A extends string,
  O extends string,
> {
  /** What may be done to this table beside the four things every table has: `["approve"]`. */
  readonly abilities?: readonly A[];
  readonly allow: AllowRules<C, R, U, A, O>;
  readonly writes?: undefined;
  /** Per column, who may read its value where the server serves rows. */
  readonly fields?: FieldRules<C, R, U, A, O>;
  readonly visibility?: undefined;
  /** `"queries"`: `read` reads the row, and hides rows a device holds all the same. */
  readonly hides?: "queries";
}

/** A table only the server writes: devices hold it, read it offline, and are refused a write to it. */
interface ServerWritten<
  C extends Columns,
  R extends string,
  U,
  A extends string,
  O extends string,
> extends Omit<DeclaredRules<C, R, U, A, O>, "allow" | "writes" | "visibility"> {
  readonly writes: "server";
  /**
   * `"server"`: a device is sent only the rows its user may read by `allow.read`, and holds no
   * other. One is sent when it comes to be theirs, and taken away again when it no longer is.
   * Such a row reaches a device from the server alone, never from another device.
   */
  readonly visibility?: "server";
  readonly allow: (handles: RuleHandles<C, R, U, A, O>) => { readonly read: Rule<never> };
}

/** A table in `everyone`, `personal` or `deviceOnly`: what the partition is *is* its rule. */
interface ReservedRules {
  readonly abilities?: undefined;
  readonly allow?: undefined;
  readonly fields?: undefined;
  /** `"server"`: the server alone hands the rows out. Only in `everyone`. */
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
export type DeclaredTable<
  D extends DrizzleTableLike,
  P extends Partition,
  U,
  A extends string = never,
> = DeclaredBase<D, P> & {
  readonly partition: P;
} & (P extends ReservedPartition
    ? ReservedRules
    : P extends ThroughPartition
      ? ServerWritten<DeclaredColumns<D, P>, RolesOf<P>, U, A, OuterOf<P>>
      :
          | DeclaredRules<DeclaredColumns<D, P>, RolesOf<P>, U, A, OuterOf<P>>
          | ServerWritten<DeclaredColumns<D, P>, RolesOf<P>, U, A, OuterOf<P>>);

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
  A extends TableAbilities = {},
  X extends ActionPartitions = {},
  I extends ActionInputs = {},
> {
  /** What the server vouches for about whoever is acting, beside their id and role. */
  readonly user?: U;
  readonly tables: {
    readonly [K in keyof D]: DeclaredTable<
      D[K],
      K extends keyof P ? P[K] : never,
      UserFields<U>,
      OwnOf<A, K>
    >;
  } & { readonly [K in keyof P]: { readonly partition: P[K] } } & {
    readonly [K in keyof A]: { readonly abilities?: A[K] };
  };
  /** What somebody may do that writes no row: run on the server by a procedure that names it. */
  readonly actions?: ActionsOf<X, I, UserFields<U>>;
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
  A extends TableAbilities = {},
  X extends ActionPartitions = {},
  I extends ActionInputs = {},
> = GroupedSchema<
  { readonly [K in keyof D]: DeclaredColumns<D[K], K extends keyof P ? P[K] : never> },
  {},
  PC
> & {
  readonly user: U;
  /** Each action, for the `.server()` procedure that performs it. */
  readonly actions: DeclaredActions<X, I>;
} & SchemaAbilities<RuledTables<P>, A, X>;

/** The tables whose rows are in a declared partition: the ones with rules, and so with abilities. */
type RuledTables<P extends TablePartitions> = {
  readonly [K in keyof P & string]: P[K] extends ReservedPartition ? never : K;
}[keyof P & string];

/** The loose view of one declared entry the conversion reads; the overload types each one. */
export interface AnyDeclaredTable {
  readonly table: DrizzleTableLike;
  readonly partition: Partition;
  readonly allow?: ((handles: never) => Rules | Pick<Rules, "read">) | undefined;
  readonly fields?: ((handles: never) => Readonly<Record<string, Rule | undefined>>) | undefined;
  readonly merge?: object | undefined;
  readonly abilities?: readonly string[] | undefined;
  readonly check?: ((handles: never) => Rule) | undefined;
  readonly formerly?: string | undefined;
  readonly writes?: "server" | undefined;
  readonly sqlWrites?: "sync" | "refuse" | undefined;
  readonly userData?: ((handles: never) => WrittenUserData) | undefined;
  readonly files?: Readonly<Record<string, FileRules | undefined>> | undefined;
  readonly follows?: Follows | undefined;
  readonly visibility?: "server" | undefined;
  readonly hides?: "queries" | undefined;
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

/** What an entry says beside its columns, its partition and its rules. */
const entryOptions = (name: string, columns: readonly string[], declared: AnyDeclaredTable) => {
  const sql = declared.sqlWrites ?? (declared.writes === "server" ? "sync" : "refuse");
  const owned = userData(name, columns, declared.userData);
  const files = tableFiles(name, columns, declared.files);
  if (files !== undefined && declared.visibility === "server" && declared.partition === everyone)
    panic(`${name}.files: a table in \`everyone\` holds no files: a file is kept for a partition`);
  return {
    ...checkRule(name, columns, declared.check),
    ...(declared.window === true && ({ sync: "window" } as const)),
    ...(declared.retired === true && ({ retired: true } as const)),
    ...(sql === "sync" && ({ sqlWrites: "sync" } as const)),
    ...(owned !== undefined && { userData: owned }),
    ...(files !== undefined && { files }),
  };
};

/** The same for a table of `everyone` the server filters, which is never served in pages. */
const omitServed = ({ sync: _sync, ...options }: ReturnType<typeof entryOptions>) => options;

/** A table's rules as data; one only the server writes has none that lets anybody else. */
const tableRules = (
  name: string,
  { writes }: Pick<AnyDeclaredTable, "writes">,
  rules: Rules | Pick<Rules, "read">,
) =>
  writes === "server"
    ? allowBlock(name, { read: rules.read, write: OPERATORS.never })
    : // SAFETY: only a table with `writes: "server"` is typed to name `read` alone
      allowBlock(name, rules as Rules);

/** Each column's rule, where `granted` is the ability to read the table. */
const fieldRules = (name: string, fields: Readonly<Record<string, Rule | undefined>>) =>
  Object.fromEntries(
    Object.entries(fields).map(([column, rule]) => [
      column,
      rule && boundRule(`${name}.fields.${column}`, grantedAs(rule, `${name}.read`)),
    ]),
  );

/** A table's `check` as data. */
const checkRule = (name: string, columns: readonly string[], check: AnyDeclaredTable["check"]) => {
  if (check === undefined) return {};
  // SAFETY: the handles carry every column by name; the entry's own type parameters, checked
  // where it was written, are what the callback was typed against
  return { check: boundRule(`${name}.check`, check(checkHandles(columns) as never)) };
};

/**
 * A declared entry as the manifest's own entry: the table's columns by the frozen mapping, less
 * the one that holds its partition's id, and its rules as the data the engine evaluates.
 */
export function manifestEntry(name: string, declared: AnyDeclaredTable): ManifestTable {
  const mapping = {};
  if (declared.merge !== undefined) Object.assign(mapping, { merge: declared.merge });
  if (declared.writes === "server") Object.assign(mapping, { byServer: true });
  // `merge` was typed against this table's columns by the overload that accepted it
  const every = fromDrizzle(declared.table, mapping);
  const partition = entryPartition(declared.partition);
  const gated = isGated(name, declared);
  const placed = placeTable(name, declared.table, declared.partition, every);
  const { columns, storage } = placed;
  const options = entryOptions(name, Object.keys(columns), declared);
  if (gated && partition === everyone)
    return { entry: { columns, visibility: "authority", ...omitServed(options) }, storage };
  const { allow, fields } = declared;
  if (isReserved(partition)) {
    if (allow !== undefined) panic(`${name}: a table in a reserved partition takes no allow rule`);
    return { entry: { columns, partition, ...options }, storage };
  }
  if (allow === undefined) panic(`${name}: a table in a declared partition needs an allow rule`);
  const handles = ruleHandles({
    table: name,
    columns: Object.keys(columns),
    abilities: declared.abilities ?? [],
  });
  for (const held of placed.partitionKeys)
    Object.defineProperty(handles.row, held, {
      get: () =>
        panic(
          `${name}: row.${held} holds the partition's id, which no rule reads: user.role(…) is already about the row's partition`,
        ),
    });
  // SAFETY: the handles carry every column and answer every user field by name; the entry's own
  // type parameters, checked where it was written, are what the callbacks were typed against
  const judged = handles as never;
  const ruled = {
    columns,
    partition,
    ...options,
    ...(gated && ({ visibility: "authority" } as const)),
    allow: () => checkHiding(name, tableRules(name, declared, allow(judged)), declared),
  };
  return {
    entry:
      fields === undefined ? ruled : { ...ruled, fields: () => fieldRules(name, fields(judged)) },
    storage,
  };
}
