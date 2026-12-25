import type { CellValue, JsonValue, Row } from "@syncmesh/kernel";

import { canonicalJson, heldAbilities, outerRoles } from "@syncmesh/kernel";

import type { PolicyNode } from "./ast.js";
import type { Truth } from "./compare.js";
import type { Items, Operand } from "./value.js";

import { sameWorth, test } from "./compare.js";
import { FAILED, cellIn, claimAt, scalarKind, storedCell, worth, writtenCell } from "./value.js";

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
  /** When the write was made, in epoch milliseconds; absent where nothing is being written. */
  readonly at?: number;
  /** Of a move: the role held where the row is going; absent where nothing here says who the user is there. */
  readonly to?: { readonly role: string | undefined };
  /** What the caller of an action passed. */
  readonly input?: Readonly<Record<string, JsonValue>>;
}

type Handlers = {
  readonly [K in PolicyNode["kind"]]: (
    node: Extract<PolicyNode, { kind: K }>,
    ctx: PolicyContext,
    items: Items,
  ) => Truth;
};

/** A cell as a rule compares it; bytes are no value a rule can compare. */
const comparable = (cell: CellValue | undefined): JsonValue | undefined =>
  cell instanceof Uint8Array ? undefined : cell;

/** Whether a value is one of a list's; a missing value, or no list at all, is a failure. */
const listed = (list: JsonValue | undefined, value: CellValue | undefined): Truth => {
  const kind = scalarKind(value);
  if (!Array.isArray(list) || kind === undefined || kind === "null") return undefined;
  return list.some((item) => item === value);
};

/** `yes` to every one, `no` to any, and otherwise a failure: the order they are asked in is nothing. */
export const everyTruth = (truths: readonly Truth[]): Truth =>
  truths.includes(false) ? false : truths.includes(undefined) ? undefined : true;

export const someTruth = (truths: readonly Truth[]): Truth =>
  truths.includes(true) ? true : truths.includes(undefined) ? undefined : false;

export const flip = (truth: Truth): Truth => (truth === undefined ? undefined : !truth);

const handlers: Handlers = {
  allow: () => true,
  deny: () => false,
  role: (node, ctx) => roleAtLeast(ctx.roles, ctx.grant.role, node.role),
  owner: (node, ctx) => sameWorth(comparable(storedCell(ctx, node.column)), ctx.grant.account),
  claimHas: (node, ctx) =>
    listed(claimAt(ctx.grant.claims, node.claim), storedCell(ctx, node.column)),
  claimIncludes: (node, ctx) => listed(claimAt(ctx.grant.claims, node.claim), node.value),
  claimEquals: (node, ctx) =>
    sameWorth(claimAt(ctx.grant.claims, node.claim), comparable(storedCell(ctx, node.column))),
  rowIs: (node, ctx) =>
    everyTruth(
      Object.entries(node.where).map(([column, expected]) => {
        const cell = comparable(storedCell(ctx, column));
        return expected === null ? (cell ?? null) === null : sameWorth(cell, comparable(expected));
      }),
    ),
  compare: (node, ctx) =>
    test(
      node.op,
      comparable(writtenCell(ctx, node.column)) ?? null,
      comparable(node.value) ?? null,
    ),
  isIn: (node, ctx) => {
    const cell = writtenCell(ctx, node.column);
    const kind = scalarKind(cell);
    return kind === undefined || kind === "null"
      ? undefined
      : node.values.some((item) => item === cell);
  },
  patchOnly: (node, ctx) => {
    const allowed = new Set<string>(node.columns);
    for (const column of (ctx.patch ?? new Map()).keys()) if (!allowed.has(column)) return false;
    return true;
  },
  is: (node, ctx, items) =>
    test(
      node.op,
      worth(node.left, ctx, items),
      node.right === undefined ? null : worth(node.right, ctx, items),
    ),
  some: (node, ctx, items) => overList(node.list, node.of, ctx, items, someTruth),
  every: (node, ctx, items) => overList(node.list, node.of, ctx, items, everyTruth),
  changed: (node, ctx) => node.columns.some((column) => changes(ctx, column)),
  outerRole: ({ partition, admits }, { grant }) =>
    admits.includes(outerRoles(grant.claims)[partition] ?? ""),
  roleAt: (node, ctx) => ctx.to && roleAtLeast(ctx.roles, ctx.to.role, node.role),
  granted: (node, ctx) => heldAbilities(ctx.grant.claims).includes(node.ability),
  any: (node, ctx, items) => someTruth(node.of.map((n) => truth(n, ctx, items))),
  all: (node, ctx, items) => everyTruth(node.of.map((n) => truth(n, ctx, items))),
  not: (node, ctx, items) => flip(truth(node.of, ctx, items)),
};

const overList = (
  list: Operand,
  of: PolicyNode,
  ctx: PolicyContext,
  items: Items,
  joined: (truths: readonly Truth[]) => Truth,
): Truth => {
  const found = worth(list, ctx, items);
  if (found === FAILED || !Array.isArray(found)) return undefined;
  return joined(found.map((item) => truth(of, ctx, [...items, item])));
};

/** Whether the write gives a column another value than the stored row has. */
const changes = (ctx: PolicyContext, column: string): boolean => {
  const written = cellIn(ctx.patch, column);
  if (written === undefined) return false;
  const stored = cellIn(ctx.row, column) ?? null;
  return stored !== written && canonical(stored) !== canonical(written);
};

/** A cell's text form: equal cells have equal texts, whatever order an object's keys are in. */
const canonical = (cell: CellValue): string =>
  cell instanceof Uint8Array ? `bytes:${cell.toString()}` : canonicalJson(cell);

/** Whether a rule holds, where it can be said at all. */
export function truth(node: PolicyNode, ctx: PolicyContext, items: Items): Truth {
  // SAFETY: handlers is total over PolicyNode["kind"], and each handler's node type is the member with that kind
  return (handlers[node.kind] as (n: PolicyNode, c: PolicyContext, i: Items) => Truth)(
    node,
    ctx,
    items,
  );
}

/**
 * Pure: two devices with the same node and context get the same verdict. No clock, no lookups. A
 * rule that fails, because a value is missing or two are of different kinds, refuses, and `not`
 * does not turn a failure into a yes.
 */
export function evaluate(node: PolicyNode, ctx: PolicyContext): boolean {
  return truth(node, ctx, []) === true;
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
