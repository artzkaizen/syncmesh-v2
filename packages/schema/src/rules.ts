import type { CellValue } from "@syncmesh/kernel";

import {
  all,
  allow,
  any,
  claimEquals,
  claimHas,
  deny,
  gt,
  gte,
  isIn,
  lt,
  lte,
  ne,
  not,
  owner,
  patchOnly,
  role,
  rowIs,
  type AllowBlock,
  type PolicyNode,
} from "@syncmesh/policy";

import type { Value } from "./column.js";
import type { Columns } from "./table.js";

declare const HOLDS: unique symbol;

/** A column of the row a rule is judged for: the row as stored, or as written by an insert. */
export interface RowRef<T> {
  readonly of: "row";
  readonly name: string;
  readonly [HOLDS]?: T;
}

/** Something the server vouches for about whoever is acting: their id, or a field `schema.user` declares. */
export interface UserRef<T> {
  readonly of: "user";
  readonly name: string;
  readonly [HOLDS]?: T;
}

/** One condition of a table's `allow` block, as the data every device and the server evaluate. */
export type Rule = PolicyNode;

type Scalar = string | number | boolean | null;

/** A column's value as a rule may write it down; a column that holds no scalar compares to nothing. */
type Constant<T> = T extends Scalar ? T : never;

/** `row.<column>`, typed from the table. */
export type RowHandle<C extends Columns> = {
  readonly [K in keyof C & string]: RowRef<Value<C[K]>>;
};

/** `user.id`, `user.role(…)` and `user.<field>` for each field `schema.user` declares. */
export type UserHandle<U, R extends string> = {
  readonly [K in Exclude<keyof U, "id" | "role"> & string]: UserRef<U[K]>;
} & {
  readonly id: UserRef<string>;
  /** The user's role in the row's partition is this one, or a more senior one where roles are ranked. */
  readonly role: (name: R) => Rule;
};

/**
 * What a table's `allow` and `fields` callbacks are handed: the typed row and user, and the
 * operators by Drizzle's names. They are passed in, so the file keeps Drizzle's own `eq` for its
 * handlers.
 */
export interface RuleHandles<C extends Columns, R extends string, U> {
  readonly user: UserHandle<U, R>;
  readonly row: RowHandle<C>;
  readonly always: Rule;
  readonly never: Rule;
  readonly and: (...rules: readonly Rule[]) => Rule;
  readonly or: (...rules: readonly Rule[]) => Rule;
  readonly not: (rule: Rule) => Rule;
  /** The column equals a constant, the user's id, or a field the server vouches for. */
  readonly eq: <T>(column: RowRef<T>, value: Constant<T> | UserRef<NonNullable<T>>) => Rule;
  readonly ne: <T>(column: RowRef<T>, value: Constant<T>) => Rule;
  readonly gt: <T>(column: RowRef<T>, value: Constant<T>) => Rule;
  readonly gte: <T>(column: RowRef<T>, value: Constant<T>) => Rule;
  readonly lt: <T>(column: RowRef<T>, value: Constant<T>) => Rule;
  readonly lte: <T>(column: RowRef<T>, value: Constant<T>) => Rule;
  /** The column is one of these constants, or in a list the user carries. */
  readonly inArray: <T>(
    column: RowRef<T>,
    list: readonly Constant<T>[] | UserRef<readonly NonNullable<T>[]>,
  ) => Rule;
  /** The write touches only these columns. */
  readonly changesOnly: (...columns: readonly RowRef<unknown>[]) => Rule;
}

/**
 * Who may do what, with every operation named: the four of them, or `read` and a `write` that
 * covers insert, update and delete. An operation left out is a type error, never a default.
 */
export type Rules =
  | {
      readonly read: Rule;
      readonly insert: Rule;
      readonly update: Rule;
      readonly delete: Rule;
      readonly write?: undefined;
    }
  | {
      readonly read: Rule;
      readonly write: Rule;
      readonly insert?: undefined;
      readonly update?: undefined;
      readonly delete?: undefined;
    };

/** A table's `allow`: `({ user, row, and, eq, … }) => ({ read, insert, update, delete })`. */
export type AllowRules<C extends Columns, R extends string, U> = (
  handles: RuleHandles<C, R, U>,
) => Rules;

/** A table's `fields`: per column, who may read its value. */
export type FieldRules<C extends Columns, R extends string, U> = (
  handles: RuleHandles<C, R, U>,
) => { readonly [K in keyof C & string]?: Rule };

const USER_ID = "id";

const comparison =
  (compare: (column: string, value: CellValue) => Rule) =>
  (column: RowRef<never>, value: Scalar): Rule =>
    compare(column.name, value);

const eq = (column: RowRef<never>, value: Scalar | UserRef<never>): Rule => {
  if (!(value instanceof Object)) return rowIs({ [column.name]: value });
  return value.name === USER_ID ? owner(column.name) : claimEquals(value.name, column.name);
};

const inArray = (column: RowRef<never>, list: readonly Scalar[] | UserRef<never>): Rule =>
  "of" in list ? claimHas(list.name, column.name) : isIn(column.name, list);

/**
 * The handles for one table. Every operator builds the rule data the engine and the Rust peer
 * already evaluate, so a rule written here changes no verdict and nothing on the wire.
 */
export function ruleHandles(columns: readonly string[]): RuleHandles<Columns, string, object> {
  const row = Object.fromEntries(
    columns.map((name) => [name, { of: "row", name } satisfies RowRef<never>]),
  );
  // a Standard Schema does not list its fields, so `user.<field>` is answered as it is asked
  const user = new Proxy(
    { role },
    {
      get: (held, name) => {
        if (name === "role") return held.role;
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a symbol key is the runtime inspecting the handle, never a field
        return typeof name === "string"
          ? ({ of: "user", name } satisfies UserRef<never>)
          : undefined;
      },
    },
  );
  // SAFETY: `row` has one reference per column, and the proxy answers `id`, `role` and every field
  // by name; the type parameters of the caller's `RuleHandles` are what narrow both
  return {
    user,
    row,
    always: allow,
    never: deny,
    and: all,
    or: any,
    not,
    eq,
    ne: comparison(ne),
    gt: comparison(gt),
    gte: comparison(gte),
    lt: comparison(lt),
    lte: comparison(lte),
    inArray,
    changesOnly: (...changed) => patchOnly(changed.map((column) => column.name)),
  } as RuleHandles<Columns, string, object>;
}

/** The named operations as the block the engine reads: nothing is allowed that was not named. */
export const allowBlock = (rules: Rules): AllowBlock => {
  const block = { $default: deny, read: rules.read };
  if (rules.write !== undefined) return { ...block, write: rules.write };
  return { ...block, insert: rules.insert, update: rules.update, delete: rules.delete };
};

/** A constant as a rule writes it: text quoted, numbers, booleans and null bare. */
const constant = (value: CellValue): string =>
  value instanceof Uint8Array ? `<${value.byteLength} bytes>` : JSON.stringify(value);

const row = (column: string): string => `row.${column}`;

/**
 * A rule in the words a table's `allow` block is written in, for a refusal that says which part
 * failed. Total: every kind of rule data has a spelling.
 *
 * @example
 * ruleWords({ kind: "owner", column: "authorId" }); // "eq(row.authorId, user.id)"
 */
export function ruleWords(rule: Rule): string {
  switch (rule.kind) {
    case "allow":
      return "always";
    case "deny":
      return "never";
    case "role":
      return `user.role(${JSON.stringify(rule.role)})`;
    case "owner":
      return `eq(${row(rule.column)}, user.id)`;
    case "claimEquals":
      return `eq(${row(rule.column)}, user.${rule.claim})`;
    case "claimHas":
      return `inArray(${row(rule.column)}, user.${rule.claim})`;
    case "claimIncludes":
      return `user.${rule.claim} includes ${JSON.stringify(rule.value)}`;
    case "rowIs":
      return Object.entries(rule.where)
        .map(([column, value]) => `eq(${row(column)}, ${constant(value)})`)
        .join(" and ");
    case "compare":
      return `${rule.op}(${row(rule.column)}, ${constant(rule.value)})`;
    case "isIn":
      return `inArray(${row(rule.column)}, [${rule.values.map(constant).join(", ")}])`;
    case "patchOnly":
      return `changesOnly(${rule.columns.map(row).join(", ")})`;
    case "any":
      return `or(${rule.of.map(ruleWords).join(", ")})`;
    case "all":
      return `and(${rule.of.map(ruleWords).join(", ")})`;
    case "not":
      return `not(${ruleWords(rule.of)})`;
  }
}
