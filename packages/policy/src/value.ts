import type { CellValue, JsonValue, Row } from "@syncmesh/kernel";

import type { PolicyContext } from "./evaluate.js";

/** Arithmetic a rule may do. */
export type ArithmeticOp = "add" | "sub" | "mul" | "div" | "mod";

/** One value a rule reads or works out, as data. */
export type Operand =
  /** A constant: a text, a number, a boolean, `null`, or a list of those. */
  | { readonly of: "const"; readonly value: JsonValue }
  /** What the server vouches for about whoever is acting: `id` is their account. */
  | { readonly of: "user"; readonly name: string }
  /** A column as it is stored, and as it is written where no row holds it yet. */
  | { readonly of: "row"; readonly column: string }
  /** A column as the write leaves it. */
  | { readonly of: "next"; readonly column: string }
  /** A field of what the caller of an action passed. */
  | { readonly of: "input"; readonly field: string }
  /** When the write was made, in epoch milliseconds, from the write's own stamp. */
  | { readonly of: "at" }
  /** The item `some` or `every` is at; `depth` counts the lists around it, from the outermost. */
  | { readonly of: "item"; readonly depth: number }
  | {
      readonly of: "math";
      readonly op: ArithmeticOp;
      readonly left: Operand;
      readonly right: Operand;
    }
  /** A text's length in Unicode code points. */
  | { readonly of: "length"; readonly text: Operand }
  /** How many items a list has. */
  | { readonly of: "size"; readonly list: Operand }
  /** The first of these that is not missing. */
  | { readonly of: "coalesce"; readonly values: readonly Operand[] };

/** No value could be worked out: the rule that asked for it fails, and a failed rule refuses. */
export const FAILED: unique symbol = Symbol("failed");

/** What an operand is worth: `null` where it is missing, and {@link FAILED} where it makes no sense. */
export type Worth = JsonValue | typeof FAILED;

/** The items `some` and `every` are at, outermost first. */
export type Items = readonly JsonValue[];

export type ScalarKind = "string" | "number" | "boolean" | "null";

/* oxlint-disable anti-slop/no-runtime-typeof -- a JSON value's runtime type is the fact being checked */
const isObject = (v: JsonValue): v is { readonly [key: string]: JsonValue } =>
  typeof v === "object" && v !== null;

/** The kind of a scalar a rule can compare, or `undefined` for bytes, arrays and objects — never identities. */
export const scalarKind = (
  v: JsonValue | CellValue | typeof FAILED | undefined,
): ScalarKind | undefined => {
  if (v === null) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "boolean";
  return undefined;
};

export const isText = (v: Worth): v is string => typeof v === "string";
export const isNumber = (v: Worth): v is number => typeof v === "number";
/* oxlint-enable anti-slop/no-runtime-typeof */

export const isList = (v: Worth): v is readonly JsonValue[] => Array.isArray(v);

/** The value under a dotted path in a grant's claims; `undefined` when the path leaves the object. */
export function claimAt(
  claims: Readonly<Record<string, JsonValue>>,
  path: string,
): JsonValue | undefined {
  let current: JsonValue | undefined = claims;
  for (const key of path.split(".")) {
    if (current === null || current === undefined || Array.isArray(current) || !isObject(current))
      return undefined;
    current = current[key];
  }
  return current;
}

export function cellIn(source: Row | undefined, column: string): CellValue | undefined {
  for (const [name, value] of source ?? []) if (name === column) return value;
  return undefined;
}

/**
 * The value a rule sees for a column that says whose a row is or what state it is in: the stored
 * row, and the incoming write only where no stored row has the column. A write cannot answer the
 * question for a row that already has an answer, so a writer who puts their own account in the
 * column an `owner` rule reads is still judged against the account that was there.
 */
export const storedCell = (ctx: PolicyContext, column: string): CellValue | undefined =>
  cellIn(ctx.row, column) ?? cellIn(ctx.patch, column);

/** The value a column has once the write is applied: the incoming write first, then the stored row. */
export const writtenCell = (ctx: PolicyContext, column: string): CellValue | undefined => {
  const written = cellIn(ctx.patch, column);
  return written === undefined ? cellIn(ctx.row, column) : written;
};

/** A cell as a rule's value: bytes are worth nothing a rule can read, and an absent cell is missing. */
const cellWorth = (cell: CellValue | undefined): Worth =>
  cell instanceof Uint8Array ? FAILED : (cell ?? null);

/** A number a rule can go on with: finite, and exact where it is whole. */
const exact = (value: number): Worth =>
  Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
    ? value
    : FAILED;

const ARITHMETIC = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => a / b,
  mod: (a, b) => a % b,
} satisfies Readonly<Record<ArithmeticOp, (a: number, b: number) => number>>;

type Worths = {
  readonly [K in Operand["of"]]: (
    operand: Extract<Operand, { of: K }>,
    ctx: PolicyContext,
    items: Items,
  ) => Worth;
};

const worths: Worths = {
  const: ({ value }) => value,
  user: ({ name }, { grant }) =>
    name === "id" ? grant.account : (claimAt(grant.claims, name) ?? null),
  row: ({ column }, ctx) => cellWorth(storedCell(ctx, column)),
  next: ({ column }, ctx) => cellWorth(writtenCell(ctx, column)),
  input: ({ field }, { input }) => (input === undefined ? FAILED : (claimAt(input, field) ?? null)),
  at: (_operand, { at }) => at ?? FAILED,
  item: ({ depth }, _ctx, items) => items[depth] ?? null,
  math: ({ op, left, right }, ctx, items) => {
    const a = worth(left, ctx, items);
    const b = worth(right, ctx, items);
    return isNumber(a) && isNumber(b) ? exact(ARITHMETIC[op](a, b)) : FAILED;
  },
  length: ({ text }, ctx, items) => {
    const found = worth(text, ctx, items);
    return isText(found) ? [...found].length : FAILED;
  },
  size: ({ list }, ctx, items) => {
    const found = worth(list, ctx, items);
    return isList(found) ? found.length : FAILED;
  },
  coalesce: ({ values }, ctx, items) => {
    for (const value of values) {
      const found = worth(value, ctx, items);
      if (found !== null) return found;
    }
    return null;
  },
};

/**
 * What an operand is worth here. Pure and total: a missing value is `null`, and what makes no
 * sense (arithmetic on a text, a division by zero, a whole number past 2^53) is {@link FAILED}.
 */
export function worth(operand: Operand, ctx: PolicyContext, items: Items): Worth {
  // SAFETY: worths is total over Operand["of"], and each one's operand type is the member with it
  return (worths[operand.of] as (o: Operand, c: PolicyContext, i: Items) => Worth)(
    operand,
    ctx,
    items,
  );
}

/** The operands an operand is made of. */
const inner = (operand: Operand): readonly Operand[] => {
  switch (operand.of) {
    case "math":
      return [operand.left, operand.right];
    case "length":
      return [operand.text];
    case "size":
      return [operand.list];
    case "coalesce":
      return operand.values;
    default:
      return [];
  }
};

/** An operand and every operand inside it. */
export const operandParts = (operand: Operand): readonly Operand[] => [
  operand,
  ...inner(operand).flatMap(operandParts),
];
