import type { Operand, PolicyNode } from "@syncmesh/policy";
import type { Temporal } from "@syncmesh/temporal";

import type { Value } from "./column.js";
import type { Partition, RolesOf } from "./partition.js";
import type { Columns } from "./table.js";

declare const HOLDS: unique symbol;
declare const NEEDS: unique symbol;

/**
 * What a rule needs beside the stored row and the user, which decides where it may be used:
 * `next` is there in an `update` alone, `write` (when it was made, what it changes) in a rule
 * about a write, and `value` (numbers, texts, lists) everywhere but `read` and `fields`, which
 * are also run as SQL. `to` is where a row is being moved, which only a `move` has.
 */
export type Need = "next" | "write" | "value" | "to";

/** One condition, as the data every device and the server evaluate. `N` is what it needs. */
export type Rule<N extends Need = Need> = PolicyNode & { readonly [NEEDS]?: N };

/** A value a rule reads or works out, typed by what it holds. */
export type RuleValue<T, N extends Need = never> = Operand & {
  readonly [HOLDS]?: T;
  readonly [NEEDS]?: N;
};

/** A column of the row a rule is judged for: the row as stored, or as written by an insert. */
export type RowRef<T> = RuleValue<T> & { readonly of: "row"; readonly column: string };

/** Something the server vouches for about whoever is acting: their id, or a field `schema.user` declares. */
export type UserRef<T> = RuleValue<T> & { readonly of: "user"; readonly name: string };

type Scalar = string | number | boolean | null;

/** A value as a rule may write it down; what holds no scalar compares to nothing. */
export type Constant<T> = T extends Scalar | Temporal.Instant ? T : never;

/** What a value is compared with: a constant of its type, or another value of it. */
type Other<T, N extends Need> = Constant<T> | RuleValue<NonNullable<T> | null, N>;

/** What a list holds. */
type Item<L> = NonNullable<L> extends readonly (infer T)[] ? T : never;

/** `row.<column>`, typed from the table. */
export type RowHandle<C extends Columns> = {
  readonly [K in keyof C & string]: RowRef<Value<C[K]>>;
};

/** `next.<column>`: the row as an update leaves it. */
export type NextHandle<C extends Columns> = {
  readonly [K in keyof C & string]: RuleValue<Value<C[K]>, "next">;
};

/** `user.id`, `user.role(…)` and `user.<field>` for each field `schema.user` declares. */
export type UserHandle<U, R extends string, O extends string = never> = {
  readonly [K in Exclude<keyof U, "id" | "role"> & string]: UserRef<U[K]>;
} & {
  readonly id: UserRef<string>;
  /**
   * The user's role in the row's partition is this one, or a more senior one where roles are
   * ranked. In a `move`, `user.role(to, "admin")` asks the same where the row is going.
   */
  readonly role: RoleQuestion<R> &
    ((to: Destination, name: R) => Rule<"to">) &
    ([O] extends [never]
      ? unknown
      : {
          /**
           * The user's role in the partition around the row's: `user.role(organization, "admin")`.
           */
          <P extends Partition>(
            partition: P["name"] extends O ? P : never,
            name: RolesOf<P>,
          ): Rule<never>;
        });
};

declare const DESTINATION: unique symbol;
/** Where a row is being moved to, as a `move` rule names it. */
export interface Destination {
  readonly [DESTINATION]: true;
}

type RoleQuestion<R extends string> = (name: R) => Rule<never>;

type Compare = <T, N extends Need = never, M extends Need = never>(
  value: RuleValue<T, N>,
  other: Other<NoInfer<T>, M>,
) => Rule<N | M>;
type Ask = <N extends Need = never>(value: RuleValue<unknown, N>) => Rule<N>;
type Calculate = <N extends Need = never, M extends Need = never>(
  left: RuleValue<number | null, N>,
  right: number | RuleValue<number | null, M>,
) => RuleValue<number, N | M | "value">;
type AskText = <N extends Need = never, M extends Need = never>(
  text: RuleValue<string | null, N>,
  part: string | RuleValue<string | null, M>,
) => Rule<N | M | "value">;
type AskItems = <T, N extends Need = never, M extends Need = never>(
  list: RuleValue<T, N>,
  rule: (item: RuleValue<Item<T>>) => Rule<M>,
) => Rule<N | M | "value">;

/** The operators of the rule language, by Drizzle's names where Drizzle has one. */
export interface RuleOperators {
  readonly always: Rule<never>;
  readonly never: Rule<never>;
  readonly and: <N extends Need = never>(...rules: readonly Rule<N>[]) => Rule<N>;
  readonly or: <N extends Need = never>(...rules: readonly Rule<N>[]) => Rule<N>;
  /** The other way round. A rule that failed, for want of a value, still refuses. */
  readonly not: <N extends Need = never>(rule: Rule<N>) => Rule<N>;
  /** `then` where the condition holds, and `otherwise` where it does not. */
  readonly when: <N extends Need = never>(
    condition: Rule<N>,
    then: Rule<N>,
    otherwise: Rule<N>,
  ) => Rule<N>;
  readonly eq: Compare;
  readonly ne: Compare;
  readonly gt: Compare;
  readonly gte: Compare;
  readonly lt: Compare;
  readonly lte: Compare;
  readonly isNull: Ask;
  readonly isNotNull: Ask;
  /** The value, or the fallback where it is missing. */
  readonly coalesce: <T, N extends Need = never, M extends Need = never>(
    value: RuleValue<T, N>,
    fallback: Other<NoInfer<T>, M>,
  ) => RuleValue<NonNullable<T>, N | M>;
  /** The value is one of these constants, or in a list the user or the row carries. */
  readonly inArray: <T, N extends Need = never, M extends Need = never>(
    value: RuleValue<T, N>,
    list: readonly Constant<NoInfer<T>>[] | RuleValue<readonly NonNullable<NoInfer<T>>[] | null, M>,
  ) => Rule<N | M>;
  /** How many items a list has. */
  readonly size: <N extends Need = never>(
    list: RuleValue<readonly unknown[] | null, N>,
  ) => RuleValue<number, N | "value">;
  readonly some: AskItems;
  readonly every: AskItems;
  readonly add: Calculate & AddTime;
  readonly sub: Calculate & AddTime;
  readonly mul: Calculate;
  readonly div: Calculate;
  readonly mod: Calculate;
  /** A text's length in Unicode code points. */
  readonly length: <N extends Need = never>(
    text: RuleValue<string | null, N>,
  ) => RuleValue<number, N | "value">;
  readonly startsWith: AskText;
  readonly endsWith: AskText;
  readonly contains: AskText;
}

/** A moment, moved by a length of time that is the same everywhere: days and shorter. */
type AddTime = <N extends Need = never>(
  moment: RuleValue<Temporal.Instant | null, N>,
  time: Temporal.DurationLike,
) => RuleValue<Temporal.Instant, N | "value">;

/** What a rule may ask of the write itself. */
export interface WriteOperators<C extends Columns> {
  /** When the write was made, from its own stamp. It holds an honest device to a rule, not a cheat. */
  readonly at: RuleValue<Temporal.Instant, "write">;
  /** The write gives this column another value. */
  readonly changed: (column: RowRef<unknown>) => Rule<"write">;
  /** The write leaves every one of these columns as it is. */
  readonly unchanged: (...columns: readonly RowRef<unknown>[]) => Rule<"write">;
  /** The write touches only these columns. */
  readonly changesOnly: (...columns: readonly RowRef<unknown>[]) => Rule<"write">;
  /** The write takes a column from one value to another. */
  readonly moves: <T>(
    column: RowRef<T>,
    step: { readonly from: Constant<NoInfer<T>>; readonly to: Constant<NoInfer<T>> },
  ) => Rule<"next">;
  readonly next: NextHandle<C>;
}

/** `can.<ability>`, for each of a table's own abilities. */
export type CanHandle<A extends string> = { readonly [K in A]: Rule<never> };

/**
 * What a table's `allow` and `fields` callbacks are handed: the typed row and user, and the
 * operators. They are passed in, so the file keeps Drizzle's own `eq` for its handlers.
 */
export interface RuleHandles<
  C extends Columns,
  R extends string,
  U,
  A extends string = never,
  O extends string = never,
>
  extends RuleOperators, WriteOperators<C> {
  readonly user: UserHandle<U, R, O>;
  readonly row: RowHandle<C>;
  /** Where the row is going, in `move`: `user.role(to, "admin")`. */
  readonly to: Destination;
  /** The user's role was given this operation on this table. */
  readonly granted: Rule<never>;
  readonly can: CanHandle<A>;
}

/** What a table's `check` is handed: the row being written, when, and the operators. No user. */
export interface CheckHandles<C extends Columns>
  extends RuleOperators, Pick<WriteOperators<C>, "at"> {
  readonly row: RowHandle<C>;
}

/**
 * Who may do what, with every operation named: the four of them, or `read` and a `write` that
 * covers insert, update and delete. An operation left out is a type error, never a default.
 * `move` is the exception: a table that does not name it has rows that stay where they are.
 */
export type Rules = { readonly move?: Rule<"write" | "value" | "to"> } & (
  | {
      readonly read: Rule<never>;
      readonly insert: Rule<"write" | "value">;
      readonly update: Rule<Exclude<Need, "to">>;
      readonly delete: Rule<"write" | "value">;
      readonly write?: undefined;
    }
  | {
      readonly read: Rule<never>;
      readonly write: Rule<"write" | "value">;
      readonly insert?: undefined;
      readonly update?: undefined;
      readonly delete?: undefined;
    }
);

/** A table's `allow`: `({ user, row, and, eq, … }) => ({ read, insert, update, delete })`. */
export type AllowRules<
  C extends Columns,
  R extends string,
  U,
  A extends string = never,
  O extends string = never,
> = (handles: RuleHandles<C, R, U, A, O>) => Rules;

/** A table's `fields`: per column, who may read its value. */
export type FieldRules<
  C extends Columns,
  R extends string,
  U,
  A extends string = never,
  O extends string = never,
> = (handles: RuleHandles<C, R, U, A, O>) => { readonly [K in keyof C & string]?: Rule<never> };

/** A table's `check`: what is true of every row, whoever writes it. */
export type CheckRule<C extends Columns> = (handles: CheckHandles<C>) => Rule<"write" | "value">;
