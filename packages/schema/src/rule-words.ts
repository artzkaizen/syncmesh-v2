import type { JsonValue } from "@syncmesh/kernel";

import { valueRuleWords } from "@syncmesh/policy";

import type { Rule } from "./rule-types.js";

const spelled = (value: JsonValue | Uint8Array): string =>
  value instanceof Uint8Array ? `<${value.byteLength} bytes>` : JSON.stringify(value);

const rowWord = (column: string): string => `row.${column}`;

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
      return `eq(${rowWord(rule.column)}, user.id)`;
    case "claimEquals":
      return `eq(${rowWord(rule.column)}, user.${rule.claim})`;
    case "claimHas":
      return `inArray(${rowWord(rule.column)}, user.${rule.claim})`;
    case "claimIncludes":
      return `user.${rule.claim} includes ${JSON.stringify(rule.value)}`;
    case "rowIs":
      return Object.entries(rule.where)
        .map(([column, value]) => `eq(${rowWord(column)}, ${spelled(value)})`)
        .join(" and ");
    case "compare":
      return `${rule.op}(${rowWord(rule.column)}, ${spelled(rule.value)})`;
    case "isIn":
      return `inArray(${rowWord(rule.column)}, [${rule.values.map(spelled).join(", ")}])`;
    case "patchOnly":
      return `changesOnly(${rule.columns.map(rowWord).join(", ")})`;
    case "any":
      return `or(${rule.of.map(ruleWords).join(", ")})`;
    case "all":
      return `and(${rule.of.map(ruleWords).join(", ")})`;
    case "not":
      return `not(${ruleWords(rule.of)})`;
    default:
      return valueRuleWords(rule, ruleWords);
  }
}
