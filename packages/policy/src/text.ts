import type { CellValue } from "@syncmesh/kernel";

import type { PolicyNode } from "./ast.js";

import { valueRuleWords, type ValueRule } from "./words.js";

/** A constant as the builders take it: text quoted, numbers, booleans and null bare. */
const constant = (value: CellValue): string =>
  value instanceof Uint8Array ? `<${value.byteLength} bytes>` : JSON.stringify(value);

const quoted = (text: string): string => JSON.stringify(text);

type Texts = {
  readonly [K in Exclude<PolicyNode["kind"], ValueRule["kind"]>]: (
    node: Extract<PolicyNode, { kind: K }>,
  ) => string;
};

const texts: Texts = {
  allow: () => "allow",
  deny: () => "deny",
  role: (node) => `role(${quoted(node.role)})`,
  owner: (node) => `owner(${quoted(node.column)})`,
  claimHas: (node) => `claimHas(${quoted(node.claim)}, ${quoted(node.column)})`,
  claimEquals: (node) => `claimEquals(${quoted(node.claim)}, ${quoted(node.column)})`,
  claimIncludes: (node) => `claimIncludes(${quoted(node.claim)}, ${quoted(node.value)})`,
  rowIs: (node) =>
    `rowIs({ ${Object.entries(node.where)
      .map(([column, value]) => `${column}: ${constant(value)}`)
      .join(", ")} })`,
  compare: (node) => `${node.op}(${quoted(node.column)}, ${constant(node.value)})`,
  isIn: (node) => `isIn(${quoted(node.column)}, [${node.values.map(constant).join(", ")}])`,
  patchOnly: (node) => `patchOnly([${node.columns.map(quoted).join(", ")}])`,
  any: (node) => `any(${node.of.map(ruleText).join(", ")})`,
  all: (node) => `all(${node.of.map(ruleText).join(", ")})`,
  not: (node) => `not(${ruleText(node.of)})`,
};

const isValueRule = (node: PolicyNode): node is ValueRule => !Object.hasOwn(texts, node.kind);

/**
 * A rule as it would be written with this package's builders — `role("admin")`,
 * `owner("createdBy")`, `any(role("admin"), owner("createdBy"))` — for a person reading a
 * verdict's why. Total: every node has a spelling.
 *
 * @example
 * ruleText(all(role("member"), patchOnly(["title"]))); // 'all(role("member"), patchOnly(["title"]))'
 */
export function ruleText(node: PolicyNode): string {
  if (isValueRule(node)) return valueRuleWords(node, ruleText);
  // SAFETY: texts is total over the other kinds, and each one's node type is the member with it
  return (texts[node.kind] as (n: PolicyNode) => string)(node);
}
