import type { CellValue } from "@syncmesh/kernel";

import { ABILITIES, OUTER_ROLES } from "@syncmesh/kernel";

import type { TestOp } from "./compare.js";
import type { Operand } from "./value.js";

import { operandParts } from "./value.js";

/** A rule as data: no closures, so every device evaluates the same one and it can sync as the `_policy` row (RFC-0008). */
export type PolicyNode =
  | { readonly kind: "allow" }
  | { readonly kind: "deny" }
  /** The grant's role is this one or more senior in the kind's ladder. */
  | { readonly kind: "role"; readonly role: string }
  /** The row's column equals the grant's account. Read from the stored row; from the write only where no stored row has the column. */
  | { readonly kind: "owner"; readonly column: string }
  /** The row's column value is in the list the grant carries under `claim` (dotted path). Read as `owner` reads its column. */
  | { readonly kind: "claimHas"; readonly claim: string; readonly column: string }
  | { readonly kind: "claimEquals"; readonly claim: string; readonly column: string }
  /** A constant is in the list the grant carries under `claim` — `can(module, action)` is this. */
  | { readonly kind: "claimIncludes"; readonly claim: string; readonly value: string }
  /** The row is in this state: each column equals its constant. Read from the stored row, as `owner` reads its column. */
  | { readonly kind: "rowIs"; readonly where: Readonly<Record<string, CellValue>> }
  /** The column stands in this relation to a constant, read from the write first: a check on the value being written. `rowIs` is the state the row is already in. */
  | {
      readonly kind: "compare";
      readonly column: string;
      readonly op: CompareOp;
      readonly value: CellValue;
    }
  /** The column is one of these constants, read from the write first, as `compare` reads it. */
  | { readonly kind: "isIn"; readonly column: string; readonly values: readonly CellValue[] }
  /** Every column the write touches is one of these. */
  | { readonly kind: "patchOnly"; readonly columns: readonly string[] }
  /** A question asked of one value, or of two: any two of a column, a user field and a constant. */
  | {
      readonly kind: "is";
      readonly op: TestOp;
      readonly left: Operand;
      readonly right?: Operand;
    }
  /** The rule holds for at least one item of a list; inside it, `item` is the one it is at. */
  | { readonly kind: "some"; readonly list: Operand; readonly of: PolicyNode }
  /** The rule holds for every item of a list, and for an empty one. */
  | { readonly kind: "every"; readonly list: Operand; readonly of: PolicyNode }
  /** The write gives at least one of these columns another value than it has. */
  | { readonly kind: "changed"; readonly columns: readonly string[] }
  /** The user's role in the partition of this kind around the row's is one of these. */
  | { readonly kind: "outerRole"; readonly partition: string; readonly admits: readonly string[] }
  /** The user's role where the row is being moved to is this one, or more senior. Asked of a move alone. */
  | { readonly kind: "roleAt"; readonly role: string }
  /** The user holds this ability in the row's partition: `notes.delete`, `actions.exportReports`. */
  | { readonly kind: "granted"; readonly ability: string }
  | { readonly kind: "any"; readonly of: readonly PolicyNode[] }
  | { readonly kind: "all"; readonly of: readonly PolicyNode[] }
  | { readonly kind: "not"; readonly of: PolicyNode };

/** How a column stands to a constant. Ordered comparisons hold only between two scalars of one kind. */
export type CompareOp = "ne" | "lt" | "lte" | "gt" | "gte";

export type Operation =
  | "read"
  | "insert"
  | "update"
  | "delete"
  | "replace"
  | "move"
  | (string & {});

/** Rules per operation. `write` covers insert, update and delete; `$default` covers everything else. */
export interface AllowBlock {
  readonly $default: PolicyNode;
  readonly read?: PolicyNode;
  readonly write?: PolicyNode;
  readonly insert?: PolicyNode;
  readonly update?: PolicyNode;
  readonly delete?: PolicyNode;
  /**
   * Who may `replace()` a document column of the row — start a new lineage, the one document
   * operation that can set others' work aside (RFC-0023 §11, decided §16.2). Absent, a replace is
   * judged as the `update` it otherwise is.
   */
  readonly replace?: PolicyNode;
  /** Who may move the row to another partition of its kind. Absent, nobody may: no other rule answers for it. */
  readonly move?: PolicyNode;
  readonly [custom: string]: PolicyNode | undefined;
}

const WRITES = new Set<string>(["insert", "update", "delete"]);

/**
 * `block[op] ?? block.write (for writes) ?? block.$default` — and a `replace` with no rule of its
 * own resolves exactly as `update` does.
 */
export function resolveAllow(block: AllowBlock, op: Operation): PolicyNode {
  return allowEntry(block, op).node;
}

/** Which entry of an allow block answers for an operation, and the rule it holds. */
export interface AllowEntry {
  /** The key the rule was found under: the operation's own, `write`, `update` or `$default`. */
  readonly key: string;
  readonly node: PolicyNode;
}

/** {@link resolveAllow}, naming the entry the rule came from — the "which rule" of a verdict's why. */
export function allowEntry(block: AllowBlock, op: Operation): AllowEntry {
  if (op === "replace") {
    return block.replace === undefined
      ? allowEntry(block, "update")
      : { key: "replace", node: block.replace };
  }
  const own = block[op];
  if (op === "move") return { key: "move", node: own ?? deny };
  if (own !== undefined) return { key: op, node: own };
  if (WRITES.has(op) && block.write !== undefined) return { key: "write", node: block.write };
  return { key: "$default", node: block.$default };
}

export const allow: PolicyNode = { kind: "allow" };
export const deny: PolicyNode = { kind: "deny" };
export const role = (name: string): PolicyNode => ({ kind: "role", role: name });
export const owner = (column: string): PolicyNode => ({ kind: "owner", column });
export const claimHas = (claim: string, column: string): PolicyNode => ({
  kind: "claimHas",
  claim,
  column,
});
export const claimEquals = (claim: string, column: string): PolicyNode => ({
  kind: "claimEquals",
  claim,
  column,
});
export const claimIncludes = (claim: string, value: string): PolicyNode => ({
  kind: "claimIncludes",
  claim,
  value,
});
export const rowIs = (where: Readonly<Record<string, CellValue>>): PolicyNode => ({
  kind: "rowIs",
  where,
});
export const patchOnly = (columns: readonly string[]): PolicyNode => ({
  kind: "patchOnly",
  columns,
});
const compare =
  (op: CompareOp) =>
  (column: string, value: CellValue): PolicyNode => ({ kind: "compare", column, op, value });

/** Not equal — and, like every comparison here, false between values of different kinds. */
export const ne = compare("ne");
export const lt = compare("lt");
export const lte = compare("lte");
export const gt = compare("gt");
export const gte = compare("gte");
export const isIn = (column: string, values: readonly CellValue[]): PolicyNode => ({
  kind: "isIn",
  column,
  values,
});

export const any = (...of: readonly PolicyNode[]): PolicyNode => ({ kind: "any", of });
export const all = (...of: readonly PolicyNode[]): PolicyNode => ({ kind: "all", of });
export const not = (of: PolicyNode): PolicyNode => ({ kind: "not", of });

export const is = (op: TestOp, left: Operand, right?: Operand): PolicyNode =>
  right === undefined ? { kind: "is", op, left } : { kind: "is", op, left, right };
export const some = (list: Operand, of: PolicyNode): PolicyNode => ({ kind: "some", list, of });
export const every = (list: Operand, of: PolicyNode): PolicyNode => ({ kind: "every", list, of });
export const changed = (columns: readonly string[]): PolicyNode => ({ kind: "changed", columns });
export const outerRole = (partition: string, admits: readonly string[]): PolicyNode => ({
  kind: "outerRole",
  partition,
  admits,
});
export const roleAt = (name: string): PolicyNode => ({ kind: "roleAt", role: name });
export const granted = (ability: string): PolicyNode => ({ kind: "granted", ability });

/** The rules directly inside one. */
const parts = (node: PolicyNode): readonly PolicyNode[] => {
  switch (node.kind) {
    case "any":
    case "all":
      return node.of;
    case "not":
    case "some":
    case "every":
      return [node.of];
    default:
      return [];
  }
};

/** A rule and every rule inside it. */
export const rules = (node: PolicyNode): readonly PolicyNode[] => [
  node,
  ...parts(node).flatMap(rules),
];

/** The operands one rule itself holds, each with every operand inside it. */
export const nodeOperands = (node: PolicyNode): readonly Operand[] => {
  if (node.kind === "is")
    return [node.left, ...(node.right === undefined ? [] : [node.right])].flatMap(operandParts);
  return node.kind === "some" || node.kind === "every" ? operandParts(node.list) : [];
};

/** How many operators a rule may be made of: enough for any rule a person reads, and a bound on judging one. */
export const MAX_OPERATORS = 256;

/** How many operators a rule is made of. */
export const operatorCount = (node: PolicyNode): number =>
  rules(node).reduce((sum, each) => sum + 1 + nodeOperands(each).length, 0);

/** The vouched fields one rule itself reads, by their own name: a dotted path's first part. */
const ownClaims = (node: PolicyNode): readonly string[] => {
  if (node.kind === "granted") return [ABILITIES];
  if (node.kind === "outerRole") return [OUTER_ROLES];
  const paths = nodeOperands(node).flatMap((part) =>
    part.of === "user" && part.name !== "id" ? [part.name] : [],
  );
  if ("claim" in node) paths.push(node.claim);
  return paths.flatMap((path) => path.split(".").slice(0, 1));
};

/** The vouched fields a rule reads. */
export const ruleClaimNames = (node: PolicyNode): ReadonlySet<string> =>
  new Set(rules(node).flatMap(ownClaims));

/** The vouched fields an allow block reads in any of its rules. */
export const blockClaims = (block: AllowBlock): ReadonlySet<string> =>
  new Set(
    Object.values(block).flatMap((node) => (node === undefined ? [] : [...ruleClaimNames(node)])),
  );
