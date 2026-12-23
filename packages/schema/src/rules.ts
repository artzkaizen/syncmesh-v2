import type { JsonValue } from "@syncmesh/kernel";
import type { AllowBlock, ArithmeticOp, Operand, PolicyNode, TestOp } from "@syncmesh/policy";

import {
  MAX_OPERATORS,
  all,
  allow,
  any,
  changed,
  claimEquals,
  claimHas,
  deny,
  every,
  granted,
  is,
  not,
  operatorCount,
  outerRole,
  owner,
  patchOnly,
  role,
  roleAt,
  rowIs,
  rules as rulesInside,
  some,
} from "@syncmesh/policy";
import { panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Partition } from "./partition.js";
import type { Rule, Rules } from "./rule-types.js";

const USER_ID = "id";

/** What a rule's author wrote where a value goes. */
type Written =
  | Operand
  | Temporal.Instant
  | string
  | number
  | boolean
  | null
  | readonly (string | number | boolean | null | Temporal.Instant)[];

const isWrittenList = (written: Written): written is Extract<Written, readonly unknown[]> =>
  Array.isArray(written);

const isOperand = (written: Written): written is Operand =>
  written instanceof Object && "of" in written && !(written instanceof Temporal.Instant);

const constant = (value: Exclude<Written, Operand>): JsonValue => {
  if (value instanceof Temporal.Instant) return value.epochMilliseconds;
  return isWrittenList(value)
    ? value.map((item) => (item instanceof Temporal.Instant ? item.epochMilliseconds : item))
    : value;
};

const operand = (written: Written): Operand =>
  isOperand(written) ? written : { of: "const", value: constant(written) };

const compare =
  (op: TestOp) =>
  (value: Operand, other: Written): PolicyNode =>
    is(op, value, operand(other));

/**
 * Equality, with a missing constant asked for as what it is. The forms a rule data had before two
 * values could be compared are kept where they say the same: a stored column beside a constant,
 * the user's id, or a field the server vouches for.
 */
const equal = (value: Operand, other: Written): PolicyNode => {
  if (other === null) return is("isNull", value);
  if (value.of !== "row") return is("eq", value, operand(other));
  if (!isOperand(other)) {
    const written = constant(other);
    return written instanceof Object
      ? is("eq", value, { of: "const", value: written })
      : rowIs({ [value.column]: written });
  }
  if (other.of !== "user") return is("eq", value, other);
  return other.name === USER_ID ? owner(value.column) : claimEquals(other.name, value.column);
};

const inArray = (value: Operand, list: Written): PolicyNode =>
  value.of === "row" && isOperand(list) && list.of === "user"
    ? claimHas(list.name, value.column)
    : is("in", value, operand(list));

const calculate =
  (op: ArithmeticOp) =>
  (left: Operand, right: Written | Temporal.DurationLike): Operand => {
    // SAFETY: a value is one of `Written`'s forms, and what is left is a length of time
    const time = isTime(right) ? milliseconds(right) : operand(right as Written);
    return { of: "math", op, left, right: time };
  };

const isTime = (value: Written | Temporal.DurationLike): value is Temporal.DurationLike =>
  value instanceof Object && !Array.isArray(value) && !("of" in value);

/** A length of time as the number a moment moves by. A month has no one length, so it throws. */
const milliseconds = (time: Temporal.DurationLike): Operand => ({
  of: "const",
  value: Temporal.Duration.from(time).total("milliseconds"),
});

/** How many lists are around the rule being written: each `some` and `every` calls its rule at once. */
let depth = 0;

const overItems =
  (build: (list: Operand, of: PolicyNode) => PolicyNode) =>
  (list: Operand, rule: (item: Operand) => PolicyNode): PolicyNode => {
    const item: Operand = { of: "item", depth };
    depth += 1;
    try {
      return build(list, rule(item));
    } finally {
      depth -= 1;
    }
  };

const names = (columns: readonly Extract<Operand, { of: "row" }>[]) =>
  columns.map((each) => each.column);

/** The operators, which are the same in every rule. */
export const OPERATORS = {
  always: allow,
  never: deny,
  and: all,
  or: any,
  not,
  when: (condition: PolicyNode, then: PolicyNode, otherwise: PolicyNode) =>
    any(all(condition, then), all(not(condition), otherwise)),
  eq: equal,
  ne: (value: Operand, other: Written) =>
    other === null ? is("isNotNull", value) : is("ne", value, operand(other)),
  gt: compare("gt"),
  gte: compare("gte"),
  lt: compare("lt"),
  lte: compare("lte"),
  isNull: (value: Operand) => is("isNull", value),
  isNotNull: (value: Operand) => is("isNotNull", value),
  coalesce: (value: Operand, fallback: Written): Operand => ({
    of: "coalesce",
    values: [value, operand(fallback)],
  }),
  inArray,
  size: (list: Operand): Operand => ({ of: "size", list }),
  some: overItems(some),
  every: overItems(every),
  add: calculate("add"),
  sub: calculate("sub"),
  mul: calculate("mul"),
  div: calculate("div"),
  mod: calculate("mod"),
  length: (text: Operand): Operand => ({ of: "length", text }),
  startsWith: compare("startsWith"),
  endsWith: compare("endsWith"),
  contains: compare("contains"),
  at: { of: "at" },
  changed: (column: Extract<Operand, { of: "row" }>) => changed([column.column]),
  unchanged: (...columns: readonly Extract<Operand, { of: "row" }>[]) =>
    not(changed(names(columns))),
  changesOnly: (...columns: readonly Extract<Operand, { of: "row" }>[]) =>
    patchOnly(names(columns)),
  moves: (
    { column }: Extract<Operand, { of: "row" }>,
    { from, to }: { readonly from: Written; readonly to: Written },
  ) => all(equal({ of: "row", column }, from), equal({ of: "next", column }, to)),
} as const;

/** `granted`, before the operation it is written in is known. */
const GRANTED = granted("");

/** Where a row is being moved to: `to`, which only `user.role(to, …)` reads. */
const TO = { going: true } as const;

/** `user.role("admin")`, or `user.role(organization, "admin")` for the partition around the row's. */
const askedRole = (partition: string | Partition | typeof TO, name?: string): PolicyNode => {
  if (!(partition instanceof Object)) return role(partition);
  if ("going" in partition) return roleAt(name ?? "");
  const { names, ordered } = partition.roles;
  const at = names.indexOf(name ?? "");
  // the roles that will do are written into the rule: a device judges it with no other partition's
  // declaration in hand
  const admits = at === -1 ? [] : ordered ? names.slice(0, at + 1) : [names[at] ?? ""];
  return outerRole(partition.name, admits);
};

/** What names the user: `id`, `role(…)`, and each vouched field by its own name. */
export const userHandle = () =>
  // a Standard Schema does not list its fields, so `user.<field>` is answered as it is asked
  new Proxy(
    { role: askedRole },
    {
      get: (held, name) => {
        if (name === "role") return held.role;
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a symbol key is the runtime inspecting the handle, never a field
        return typeof name === "string" ? { of: "user", name } : undefined;
      },
    },
  );

const refs = (columns: readonly string[], of: "row" | "next") =>
  Object.fromEntries(columns.map((column) => [column, { of, column } satisfies Operand]));

/** What one table's rules are written with. */
export interface TableHandles {
  readonly table: string;
  readonly columns: readonly string[];
  /** The table's own abilities, beside the four every table has. */
  readonly abilities?: readonly string[];
}

/** The handles of a table's `allow` and `fields`. The types of the entry they are for narrow them. */
export const ruleHandles = ({ table, columns, abilities = [] }: TableHandles) => ({
  ...OPERATORS,
  user: userHandle(),
  row: refs(columns, "row"),
  next: refs(columns, "next"),
  to: TO,
  granted: GRANTED,
  can: Object.fromEntries(abilities.map((name) => [name, granted(`${table}.${name}`)])),
});

/** The handles of a table's `check`, where `row` is the row as the write leaves it. */
export const checkHandles = (columns: readonly string[]) => ({
  ...OPERATORS,
  row: refs(columns, "next"),
});

/** A rule with `granted` as the ability of the operation it stands in. */
export const grantedAs = (rule: PolicyNode, ability: string): PolicyNode => {
  switch (rule.kind) {
    case "granted":
      return rule.ability === "" ? granted(ability) : rule;
    case "any":
    case "all":
      return { ...rule, of: rule.of.map((each) => grantedAs(each, ability)) };
    case "not":
    case "some":
    case "every":
      return { ...rule, of: grantedAs(rule.of, ability) };
    default:
      return rule;
  }
};

const asksGranted = (rule: PolicyNode): boolean =>
  rulesInside(rule).some((each) => each.kind === "granted" && each.ability === "");

/** Refuses a rule no device would judge. A definition mistake throws at module load. */
export const boundRule = (where: string, rule: PolicyNode): PolicyNode =>
  operatorCount(rule) > MAX_OPERATORS
    ? panic(`${where}: a rule has at most ${MAX_OPERATORS} operators, and this has more`)
    : rule;

/** The named operations as the block the engine reads: nothing is allowed that was not named. */
export const allowBlock = (table: string, rules: Rules): AllowBlock => {
  const ruled = (op: string, rule: Rule): PolicyNode =>
    boundRule(`${table}.allow.${op}`, grantedAs(rule, `${table}.${op}`));
  const block = {
    $default: deny,
    read: ruled("read", rules.read),
    ...(rules.move !== undefined && { move: ruled("move", rules.move) }),
  };
  if (rules.write === undefined)
    return {
      ...block,
      insert: ruled("insert", rules.insert),
      update: ruled("update", rules.update),
      delete: ruled("delete", rules.delete),
    };
  const { write } = rules;
  if (!asksGranted(write)) return { ...block, write: ruled("write", write) };
  // each of the three is an ability of its own
  return {
    ...block,
    insert: ruled("insert", write),
    update: ruled("update", write),
    delete: ruled("delete", write),
  };
};
