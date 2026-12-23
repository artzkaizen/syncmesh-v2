import type { CellValue } from "@syncmesh/kernel";
import type { PolicyNode } from "@syncmesh/policy";

import { panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Value } from "./column.js";
import type { RowHandle, Rule, RuleOperators, UserRef } from "./rule-types.js";
import type { Columns } from "./table.js";

import { boundRule, checkHandles } from "./rules.js";

/** What `userData` is handed: the row, the person asked about, and the operators. */
export interface UserDataHandles<C extends Columns> extends RuleOperators {
  readonly row: RowHandle<C>;
  /** The person whose data it is, who need not be whoever is acting. */
  readonly subject: { readonly id: UserRef<string> };
}

/** A table's `userData`: which rows are a person's, and which columns of a row that stays. */
export type UserData<C extends Columns> = (handles: UserDataHandles<C>) => {
  readonly where: Rule<never>;
  /** The row stays, and each of these columns takes this value. */
  readonly clear?: { readonly [K in keyof C & string]?: Value<C[K]> };
};

type AppCell = CellValue | Temporal.Instant;

/** The loose view of what a `userData` callback answers; {@link UserData} types each one. */
export interface WrittenUserData {
  readonly where: Rule;
  readonly clear?: Readonly<Record<string, AppCell | undefined>>;
}

/** A table's `userData` as data: a rule in which the user is the person asked about. */
export interface UserDataRule {
  readonly where: PolicyNode;
  readonly clear?: Readonly<Record<string, CellValue>>;
}

const cell = (value: AppCell): CellValue =>
  value instanceof Temporal.Instant ? value.epochMilliseconds : value;

/** A table's `userData` as data, or nothing. A definition mistake throws at module load. */
export function userData(
  name: string,
  columns: readonly string[],
  written: ((handles: never) => WrittenUserData) | undefined,
): UserDataRule | undefined {
  if (written === undefined) return undefined;
  const handles = { ...checkHandles(columns), subject: { id: { of: "user", name: "id" } } };
  // SAFETY: the handles carry every column by name; the entry's own type parameters, checked
  // where it was written, are what the callback was typed against
  const { where, clear } = written(handles as never);
  const odd = Object.keys(clear ?? {}).find((column) => !columns.includes(column));
  if (odd !== undefined) panic(`${name}.userData: there is no column "${odd}" to clear`);
  const cleared = Object.entries(clear ?? {}).flatMap(([column, value]) =>
    value === undefined ? [] : [[column, cell(value)] as const],
  );
  return {
    where: boundRule(`${name}.userData`, where),
    ...(cleared.length > 0 && { clear: Object.fromEntries(cleared) }),
  };
}
