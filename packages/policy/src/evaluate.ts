import type { CellValue, JsonValue, Row } from "@syncmesh/kernel";

import type { CompareOp, PolicyNode } from "./ast.js";

/** What a rule may read about the caller: the signed grant's account, role and claims. Nothing else. */
export interface PolicyGrant {
  readonly account: string;
  readonly role?: string;
  readonly claims: Readonly<Record<string, JsonValue>>;
}

/**
 * The roles a partition kind names, and whether their order means anything.
 *
 * `ordered` is what tells the two shapes a manifest can declare apart when `role("editor")` is
 * checked: on a ladder (senior first) it admits an editor *or anyone above*, in a flat set it
 * admits an editor and nobody else. The set carries the flag so that no evaluator — this one,
 * the SQL compilers — has to guess it from an array, where position would be secret semantics.
 */
export interface RoleSet<R extends string = string> {
  /** Every role the kind names; most senior first when `ordered`. */
  readonly names: readonly R[];
  /** Whether position is seniority (a ladder) or nothing at all (a flat set). */
  readonly ordered: boolean;
}

/** The set of a kind whose rules never name a role: nothing to hold, nothing to compare. */
export const NO_ROLES: RoleSet<never> = { names: [], ordered: true };

export interface PolicyContext {
  readonly grant: PolicyGrant;
  /** The kind's roles, and whether their order is seniority. */
  readonly roles: RoleSet;
  /** The row as it is before the write; absent for an insert or a row the device does not hold. */
  readonly row?: Row;
  /** The columns the write sets; absent for a read or a delete. */
  readonly patch?: Row;
}

type Handlers = {
  readonly [K in PolicyNode["kind"]]: (
    node: Extract<PolicyNode, { kind: K }>,
    ctx: PolicyContext,
  ) => boolean;
};

const handlers: Handlers = {
  allow: () => true,
  deny: () => false,
  role: (node, ctx) => roleAtLeast(ctx.roles, ctx.grant.role, node.role),
  owner: (node, ctx) => storedCell(ctx, node.column) === ctx.grant.account,
  claimHas: (node, ctx) => {
    const list = claimAt(ctx.grant.claims, node.claim);
    const value = storedCell(ctx, node.column);
    return (
      Array.isArray(list) && value !== undefined && list.some((item) => sameScalar(item, value))
    );
  },
  claimIncludes: (node, ctx) => {
    const list = claimAt(ctx.grant.claims, node.claim);
    return Array.isArray(list) && list.some((item) => sameScalar(item, node.value));
  },
  claimEquals: (node, ctx) => {
    const value = storedCell(ctx, node.column);
    return value !== undefined && sameScalar(claimAt(ctx.grant.claims, node.claim), value);
  },
  rowIs: (node, ctx) =>
    Object.entries(node.where).every(([column, expected]) =>
      sameScalar(storedCell(ctx, column), expected),
    ),
  compare: (node, ctx) => compareCells(writtenCell(ctx, node.column), node.op, node.value),
  isIn: (node, ctx) => {
    const value = writtenCell(ctx, node.column);
    return value !== undefined && node.values.some((item) => sameScalar(item, value));
  },
  patchOnly: (node, ctx) => {
    const allowed = new Set<string>(node.columns);
    for (const column of (ctx.patch ?? new Map()).keys()) if (!allowed.has(column)) return false;
    return true;
  },
  any: (node, ctx) => node.of.some((n) => evaluate(n, ctx)),
  all: (node, ctx) => node.of.every((n) => evaluate(n, ctx)),
  not: (node, ctx) => !evaluate(node.of, ctx),
};

/** Pure: two devices with the same node and context get the same verdict. No clock, no lookups. */
export function evaluate(node: PolicyNode, ctx: PolicyContext): boolean {
  // SAFETY: handlers is total over PolicyNode["kind"], and each handler's node type is the member with that kind
  return (handlers[node.kind] as (n: PolicyNode, c: PolicyContext) => boolean)(node, ctx);
}

/**
 * One leaf of a rule that decided a verdict, and where it sits in the tree: `path` indexes through
 * each `any` / `all` `of` list from the root, and a `not` adds a `0`. `held` is what the leaf
 * itself said, before any `not` above it turned it round.
 */
export interface PolicyStep {
  readonly node: PolicyNode;
  readonly path: readonly number[];
  readonly held: boolean;
}

/**
 * A verdict with the leaves that decided it. A denial names the leaves that failed — under `all`
 * the first that did, under `any` every one, since all of them had to — and an allow the leaves
 * that held, in the same short-circuit order {@link evaluate} reads them in.
 */
export interface PolicyVerdict {
  readonly allowed: boolean;
  readonly because: readonly PolicyStep[];
}

/**
 * {@link evaluate}, with its reasons: the same verdict, always, and the leaves of the rule that
 * reached it. Slower than `evaluate` by the steps it collects, so the write path evaluates and
 * asks this only once the answer is no.
 *
 * @example
 * const verdict = explain(any(role("admin"), owner("author")), ctx);
 * if (!verdict.allowed) console.log(verdict.because.map((step) => step.node.kind)); // ["role", "owner"]
 */
export function explain(node: PolicyNode, ctx: PolicyContext): PolicyVerdict {
  return explainAt(node, ctx, []);
}

function explainAt(node: PolicyNode, ctx: PolicyContext, path: readonly number[]): PolicyVerdict {
  if (node.kind === "not") {
    const inner = explainAt(node.of, ctx, [...path, 0]);
    return { allowed: !inner.allowed, because: inner.because };
  }
  if (node.kind === "all" || node.kind === "any") {
    // `all` stops at its first no, `any` at its first yes; until then every reason is collected
    const stopsAt = node.kind === "any";
    const because: PolicyStep[] = [];
    for (const [index, child] of node.of.entries()) {
      const verdict = explainAt(child, ctx, [...path, index]);
      if (verdict.allowed === stopsAt) return verdict;
      because.push(...verdict.because);
    }
    return { allowed: !stopsAt, because };
  }
  const held = evaluate(node, ctx);
  return { allowed: held, because: [{ node, path, held }] };
}

function cellIn(source: Row | undefined, column: string): CellValue | undefined {
  for (const [name, value] of source ?? []) if (name === column) return value;
  return undefined;
}

/**
 * The value a rule sees for a column that says whose a row is or what state it is in: the stored
 * row, and the incoming write only where no stored row has the column. A write cannot answer the
 * question for a row that already has an answer, so a writer who puts their own account in the
 * column an `owner` rule reads is still judged against the account that was there.
 */
function storedCell(ctx: PolicyContext, column: string): CellValue | undefined {
  return cellIn(ctx.row, column) ?? cellIn(ctx.patch, column);
}

/**
 * The columns of the stored row one leaf of a rule reads, for the write `patch` is: what an allow
 * rested on, asked of each leaf {@link explain} names. A leaf that reads the incoming write
 * first reads the row only where the write does not set the column.
 */
export function storedColumns(node: PolicyNode, patch: Row | undefined): readonly string[] {
  if (node.kind === "owner" || node.kind === "claimHas" || node.kind === "claimEquals")
    return [node.column];
  if (node.kind === "rowIs") return Object.keys(node.where);
  if (node.kind === "compare" || node.kind === "isIn")
    return cellIn(patch, node.column) === undefined ? [node.column] : [];
  return [];
}

/** The value a rule sees for a column whose new value it checks: the incoming write first, then the stored row. */
function writtenCell(ctx: PolicyContext, column: string): CellValue | undefined {
  return cellIn(ctx.patch, column) ?? cellIn(ctx.row, column);
}

/**
 * Whether `have` satisfies `role(wanted)` in this set: on a ladder (senior first), `wanted` or
 * anyone above it; in a flat set, exactly `wanted`. An unknown role on either side is never
 * enough. What `role("admin")` means in a rule — and what a server check must mean too.
 */
export function roleAtLeast(roles: RoleSet, have: string | undefined, wanted: string): boolean {
  if (have === undefined) return false;
  const mine = roles.names.indexOf(have);
  const needed = roles.names.indexOf(wanted);
  if (mine === -1 || needed === -1) return false;
  return roles.ordered ? mine <= needed : mine === needed;
}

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

/* oxlint-disable anti-slop/no-runtime-typeof -- a JSON value's runtime type is the fact being checked */
const isObject = (v: JsonValue): v is { readonly [key: string]: JsonValue } =>
  typeof v === "object" && v !== null;

export type ScalarKind = "string" | "number" | "boolean" | "null";

/** The kind of a scalar a rule can compare, or `undefined` for bytes, arrays and objects — never identities. */
export const scalarKind = (v: JsonValue | CellValue | undefined): ScalarKind | undefined => {
  if (v === null) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "boolean";
  return undefined;
};

/**
 * An ordered comparison, and the same strictness equality has: two scalars of one kind, or false.
 * A null orders against nothing, and a boolean has no order — both read as "the rule is not
 * satisfied", never as an accidental true.
 */
const compareCells = (
  value: CellValue | undefined,
  op: CompareOp,
  expected: CellValue,
): boolean => {
  if (op === "ne") return value !== undefined && !sameScalar(expected, value);
  const kind = scalarKind(value);
  if (kind === undefined || kind === "null" || kind === "boolean") return false;
  if (scalarKind(expected) !== kind) return false;
  // SAFETY: both sides just proved the same orderable kind — two strings, or two numbers
  const [a, b] = [value, expected] as [string, string] | [number, number];
  if (op === "lt") return a < b;
  if (op === "lte") return a <= b;
  if (op === "gt") return a > b;
  return a >= b;
};

/** Scalars compare by value; bytes, arrays and objects never match a rule (they are not identities). */
const sameScalar = (a: JsonValue | CellValue | undefined, b: CellValue): boolean =>
  scalarKind(a) !== undefined && a === b;
/* oxlint-enable anti-slop/no-runtime-typeof */
