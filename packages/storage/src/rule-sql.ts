import type { CellValue, JsonValue } from "@syncmesh/kernel";
import type { Operand, PolicyNode, ScalarKind, TestOp } from "@syncmesh/policy";

import { is, scalarKind } from "@syncmesh/policy";

import type { SqlValue } from "./driver.js";

/** SQL with one `?` per param, in order. */
export interface Compiled {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

/** A value as SQL, in the form its kind is compared in. */
export interface ValueSql extends Compiled {
  readonly kind: ScalarKind;
}

/**
 * Where one compiler finds what a rule names. A device knows who is asking and writes their
 * values in; the database's own policies read them from the session.
 */
export interface RuleSqlSource {
  /** A column in the form it is compared in; nothing for one the table lacks or that holds no scalar. */
  readonly column: (name: string) => ValueSql | undefined;
  /** A constant, or nothing for one that is no scalar. */
  readonly constant: (value: JsonValue) => ValueSql | undefined;
  /** Something vouched for about the user, as this kind; SQL's NULL where it is missing or of another. */
  readonly user: (name: string, kind: ScalarKind) => ValueSql | undefined;
  /** What `x IN (…)` takes for a list the user carries, a list column or a constant list. */
  readonly items: (list: Operand, kind: ScalarKind) => ItemsSql | undefined;
  /** Whether what the user is vouched for is missing. */
  readonly userMissing: (name: string) => Compiled;
  readonly role: (name: string) => Compiled;
  readonly granted: (ability: string) => Compiled;
  /** The role held in the partition of a kind around the row's is one of these. */
  readonly outerRole: (partition: string, admits: readonly string[]) => Compiled;
  /** Whether a list the user carries has this in it; NULL where they carry no such list. */
  readonly userHas: (name: string, value: string) => Compiled;
  readonly always: Compiled;
  readonly never: Compiled;
  /** Orders texts by code point, as every evaluator does. */
  readonly collate: string;
}

export interface ItemsSql extends Compiled {
  /** Whether there is a list at all; a rule about none fails. */
  readonly present: Compiled;
}

const OPERATORS = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" } as const;

const isCompared = (op: TestOp): op is keyof typeof OPERATORS => Object.hasOwn(OPERATORS, op);

/** SQL's own word for a rule that failed: `NOT` leaves it as it is, and no row passes on it. */
const FAILS: Compiled = { sql: "NULL", params: [] };

const joined = (parts: readonly Compiled[], sql: string): Compiled => ({
  sql,
  params: parts.flatMap((part) => part.params),
});

/** The kind a value has whatever the row and the user hold; nothing where only its data says. */
const knownKind = (operand: Operand, source: RuleSqlSource): ScalarKind | undefined => {
  switch (operand.of) {
    case "const": {
      const kind = scalarKind(operand.value);
      return kind === "null" ? undefined : kind;
    }
    case "user":
      return operand.name === "id" ? "string" : undefined;
    case "row":
    case "next":
      return source.column(operand.column)?.kind;
    case "coalesce":
      return operand.values.map((value) => knownKind(value, source)).find(Boolean);
    default:
      return undefined;
  }
};

/** One value as SQL. What only a write has, or no SQL answers alike everywhere, is nothing. */
const compileValue = (
  operand: Operand,
  kind: ScalarKind,
  source: RuleSqlSource,
): ValueSql | undefined => {
  const typed = (value: ValueSql | undefined) => (value?.kind === kind ? value : undefined);
  switch (operand.of) {
    case "const":
      return typed(source.constant(operand.value));
    case "user":
      return typed(source.user(operand.name, kind));
    case "row":
    case "next":
      return typed(source.column(operand.column));
    case "coalesce": {
      const parts = operand.values.flatMap((value) => compileValue(value, kind, source) ?? []);
      // SQLite takes no `COALESCE` of one value, which is what is left when the others have no SQL here
      if (parts.length <= 1) return typed(parts[0]);
      return { ...joined(parts, `COALESCE(${parts.map((part) => part.sql).join(", ")})`), kind };
    }
    default:
      return undefined;
  }
};

const missing = (operand: Operand, source: RuleSqlSource): Compiled => {
  switch (operand.of) {
    case "const":
      return { sql: operand.value === null ? "1 = 1" : "1 = 0", params: [] };
    case "user":
      return operand.name === "id"
        ? { sql: "1 = 0", params: [] }
        : source.userMissing(operand.name);
    case "row":
    case "next": {
      const column = source.column(operand.column);
      return column === undefined ? FAILS : { ...column, sql: `${column.sql} IS NULL` };
    }
    case "coalesce": {
      const parts = operand.values.map((value) => missing(value, source));
      return joined(parts, `(${parts.map((part) => part.sql).join(" AND ")})`);
    }
    default:
      return FAILS;
  }
};

const compileIn = (value: Operand, list: Operand, source: RuleSqlSource): Compiled => {
  const kind = knownKind(value, source) ?? "string";
  const left = compileValue(value, kind, source);
  const items = source.items(list, kind);
  if (left === undefined || items === undefined) return FAILS;
  const asked = items.sql === "" ? "1 = 0" : `${left.sql} IN (${items.sql})`;
  return joined(
    items.sql === "" ? [left, items.present] : [left, items.present, left, items],
    `CASE WHEN ${left.sql} IS NOT NULL AND ${items.present.sql} THEN ${asked} END`,
  );
};

type SqlTest = Extract<PolicyNode, { kind: "is" }>;

/** One `is` question as SQL, true, false or NULL exactly where a device says yes, no or failed. */
function compileTest(asked: PolicyNode, source: RuleSqlSource): Compiled {
  // SAFETY: every caller hands it an `is` question; `is()` is typed as the whole union
  const { op, left, right } = asked as SqlTest;
  if (right === undefined) {
    const absent = missing(left, source);
    return op === "isNull" ? absent : { ...absent, sql: `NOT (${absent.sql})` };
  }
  if (op === "in") return compileIn(left, right, source);
  if (!isCompared(op)) return FAILS;
  const kind = knownKind(left, source) ?? knownKind(right, source) ?? "string";
  const ordered = op !== "eq" && op !== "ne";
  // a boolean has no order
  if (kind === "null" || (ordered && kind === "boolean")) return FAILS;
  const [a, b] = [compileValue(left, kind, source), compileValue(right, kind, source)];
  if (a === undefined || b === undefined) return FAILS;
  const collate = ordered && kind === "string" ? source.collate : "";
  return joined([a, b], `${a.sql}${collate} ${OPERATORS[op]} ${b.sql}${collate}`);
}

const constant = (value: CellValue): Operand => ({
  of: "const",
  // bytes are no value a rule compares: a list is none either, so the question fails as it should
  value: value instanceof Uint8Array ? [] : value,
});

const row = (column: string): Operand => ({ of: "row", column });
const user = (name: string): Operand => ({ of: "user", name });

/** The kinds that name a column beside a constant or a user field, as the questions they ask. */
const question = (node: PolicyNode): PolicyNode | undefined => {
  switch (node.kind) {
    case "owner":
      return is("eq", row(node.column), user("id"));
    case "claimEquals":
      return is("eq", row(node.column), user(node.claim));
    case "claimHas":
      return is("in", row(node.column), user(node.claim));
    case "compare":
      return is(node.op, row(node.column), constant(node.value));
    case "isIn": {
      const value = node.values.flatMap((v) => (v instanceof Uint8Array ? [] : [v]));
      return is("in", row(node.column), { of: "const", value });
    }
    case "is":
      return node;
    default:
      return undefined;
  }
};

const compileLeaf = (node: PolicyNode, source: RuleSqlSource): Compiled => {
  const asked = question(node);
  if (asked !== undefined) return compileTest(asked, source);
  switch (node.kind) {
    case "allow":
    // a read changes nothing, so nothing it touches can fall outside a list of columns
    case "patchOnly":
      return source.always;
    case "role":
      return source.role(node.role);
    case "outerRole":
      return source.outerRole(node.partition, node.admits);
    case "granted":
      return source.granted(node.ability);
    case "claimIncludes":
      return source.userHas(node.claim, node.value);
    // a read rule is typed to what SQL answers alike everywhere; a published one that is not hides
    case "some":
    case "every":
    // nothing is being moved by a read
    case "roleAt":
      return FAILS;
    default:
      return source.never;
  }
};

const joinRules = (parts: readonly Compiled[], op: "AND" | "OR", none: Compiled): Compiled =>
  parts.length === 0
    ? none
    : joined(parts, `(${parts.map((part) => `(${part.sql})`).join(` ${op} `)})`);

/**
 * A rule as SQL over its table's own columns: true for exactly the rows a device lets through.
 * One compiler for every place SQL judges a rule, so no two of them can drift apart.
 */
export function compileRule(node: PolicyNode, source: RuleSqlSource): Compiled {
  const inside = (rules: readonly PolicyNode[]) => rules.map((each) => compileRule(each, source));
  switch (node.kind) {
    case "not": {
      const inner = compileRule(node.of, source);
      return { ...inner, sql: `NOT (${inner.sql})` };
    }
    case "any":
      return joinRules(inside(node.of), "OR", source.never);
    case "all":
      return joinRules(inside(node.of), "AND", source.always);
    case "rowIs": {
      const states = Object.entries(node.where).map(([column, value]) =>
        value === null ? is("isNull", row(column)) : is("eq", row(column), constant(value)),
      );
      return joinRules(inside(states), "AND", source.always);
    }
    default:
      return compileLeaf(node, source);
  }
}
