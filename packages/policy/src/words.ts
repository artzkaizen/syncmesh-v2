import type { JsonValue } from "@syncmesh/kernel";

import type { PolicyNode } from "./ast.js";
import type { Operand } from "./value.js";

const NAMES = ["item", "inner", "innermost"] as const;

/** The name an item goes by, from how many lists are around it. */
const itemName = (depth: number): string => NAMES[depth] ?? `item${depth}`;

const constant = (value: JsonValue): string => JSON.stringify(value);

/** One value in the words a rule is written in: `add(row.net, row.tax)`. */
export function operandWords(operand: Operand): string {
  switch (operand.of) {
    case "const":
      return constant(operand.value);
    case "user":
      return `user.${operand.name}`;
    case "row":
      return `row.${operand.column}`;
    case "next":
      return `next.${operand.column}`;
    case "input":
      return `input.${operand.field}`;
    case "at":
      return "at";
    case "item":
      return itemName(operand.depth);
    case "math":
      return `${operand.op}(${operandWords(operand.left)}, ${operandWords(operand.right)})`;
    case "length":
      return `length(${operandWords(operand.text)})`;
    case "size":
      return `size(${operandWords(operand.list)})`;
    case "coalesce":
      return `coalesce(${operand.values.map(operandWords).join(", ")})`;
  }
}

/** The rule kinds that ask about any two values, or about the write as a whole. */
export type ValueRule = Extract<
  PolicyNode,
  { readonly kind: "is" | "some" | "every" | "changed" | "outerRole" | "roleAt" | "granted" }
>;

const depthOf = (list: Operand): number => (list.of === "item" ? list.depth + 1 : 0);

/**
 * One of those rules in the words a table's `allow` is written in.
 *
 * @param words Spells the rule inside a `some` or an `every`.
 */
export function valueRuleWords(rule: ValueRule, words: (rule: PolicyNode) => string): string {
  switch (rule.kind) {
    case "is": {
      const op = rule.op === "in" ? "inArray" : rule.op;
      const asked = rule.right === undefined ? [rule.left] : [rule.left, rule.right];
      return `${op}(${asked.map(operandWords).join(", ")})`;
    }
    case "some":
    case "every":
      return `${rule.kind}(${operandWords(rule.list)}, (${itemName(depthOf(rule.list))}) => ${words(rule.of)})`;
    case "changed":
      return `changed(${rule.columns.map((column) => `row.${column}`).join(", ")})`;
    case "outerRole":
      return `user.role(${rule.partition}, ${JSON.stringify(rule.admits.at(-1) ?? "")})`;
    case "roleAt":
      return `user.role(to, ${JSON.stringify(rule.role)})`;
    case "granted":
      return `the ability ${rule.ability}`;
  }
}
