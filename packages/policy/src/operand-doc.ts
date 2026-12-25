import type { JsonValue } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { MalformedPolicy } from "./parse.js";
import type { ArithmeticOp, Operand } from "./value.js";

import { isRecord, isScalar, isString, malformed } from "./parse.js";

const ARITHMETIC = new Set<string>(["add", "sub", "mul", "div", "mod"]);

interface Json {
  readonly [key: string]: JsonValue;
}
type Parsed = Result<Operand, MalformedPolicy>;

const named = (json: Json, key: string, path: string, built: (name: string) => Operand): Parsed => {
  const name = json[key];
  return isString(name) ? Result.ok(built(name)) : malformed(path, `needs a ${key}`);
};

const parsers = {
  const: (j: Json, p: string) => {
    const { value } = j;
    const written =
      value !== undefined && (Array.isArray(value) ? value.every(isScalar) : isScalar(value));
    return written
      ? Result.ok({ of: "const", value })
      : malformed(p, "a constant is a scalar or a list of them");
  },
  user: (j: Json, p: string) => named(j, "name", p, (name) => ({ of: "user", name })),
  row: (j: Json, p: string) => named(j, "column", p, (column) => ({ of: "row", column })),
  next: (j: Json, p: string) => named(j, "column", p, (column) => ({ of: "next", column })),
  input: (j: Json, p: string) => named(j, "field", p, (field) => ({ of: "input", field })),
  at: () => Result.ok({ of: "at" }),
  item: (j: Json, p: string) => {
    const { depth } = j;
    return Number.isSafeInteger(depth)
      ? // SAFETY: isSafeInteger holds only for a number
        Result.ok({ of: "item", depth: depth as number })
      : malformed(p, "an item needs its depth");
  },
  math: (j: Json, p: string) => {
    if (!isString(j.op) || !ARITHMETIC.has(j.op)) return malformed(p, "unknown arithmetic");
    // SAFETY: ARITHMETIC holds exactly the ArithmeticOp members, and the guard just matched one
    const op = j.op as ArithmeticOp;
    const left = parseOperand(j.left, `${p}.left`);
    if (left.isErr()) return left;
    return parseOperand(j.right, `${p}.right`).map((right) => ({
      of: "math",
      op,
      left: left.value,
      right,
    }));
  },
  length: (j: Json, p: string) =>
    parseOperand(j.text, `${p}.text`).map((text) => ({ of: "length", text })),
  size: (j: Json, p: string) =>
    parseOperand(j.list, `${p}.list`).map((list) => ({ of: "size", list })),
  coalesce: (j: Json, p: string) => {
    if (!Array.isArray(j.values)) return malformed(p, "coalesce needs a list of values");
    const values: Operand[] = [];
    for (const [i, item] of j.values.entries()) {
      const parsed = parseOperand(item, `${p}.values[${i}]`);
      if (parsed.isErr()) return parsed;
      values.push(parsed.value);
    }
    return Result.ok({ of: "coalesce", values });
  },
} satisfies Readonly<Record<Operand["of"], (json: Json, path: string) => Parsed>>;

/** One value of a rule from data. */
export function parseOperand(json: JsonValue | undefined, path: string): Parsed {
  if (!isRecord(json) || !isString(json.of)) return malformed(path, "a value says what it is of");
  // SAFETY: hasOwn just established json.of is one of the parser keys
  const parser: ((json: Json, path: string) => Parsed) | undefined = Object.hasOwn(parsers, json.of)
    ? parsers[json.of as Operand["of"]]
    : undefined;
  return parser === undefined ? malformed(path, `unknown value "${json.of}"`) : parser(json, path);
}
