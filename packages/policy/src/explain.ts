import type { Row } from "@syncmesh/kernel";

import type { PolicyNode } from "./ast.js";
import type { Truth } from "./compare.js";
import type { PolicyContext } from "./evaluate.js";
import type { Operand } from "./value.js";

import { everyTruth, flip, someTruth, truth } from "./evaluate.js";
import { cellIn, operandParts } from "./value.js";

/**
 * One leaf of a rule that decided a verdict, and where it sits in the tree: `path` indexes through
 * each `any` / `all` `of` list from the root, and a `not` adds a `0`. `held` is what the leaf
 * itself said, before any `not` above it turned it round; a leaf that failed did not hold.
 */
export interface PolicyStep {
  readonly node: PolicyNode;
  readonly path: readonly number[];
  readonly held: boolean;
}

/**
 * A verdict with the leaves that decided it. A denial names the leaves that failed — under `all`
 * the first that did, under `any` every one, since all of them had to — and an allow the leaves
 * that held.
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
  const { said, because } = explainAt(node, ctx, []);
  return { allowed: said === true, because };
}

interface Explained {
  readonly said: Truth;
  readonly because: readonly PolicyStep[];
}

function explainAt(node: PolicyNode, ctx: PolicyContext, path: readonly number[]): Explained {
  if (node.kind === "not") {
    const inner = explainAt(node.of, ctx, [...path, 0]);
    return { said: flip(inner.said), because: inner.because };
  }
  if (node.kind === "all" || node.kind === "any") {
    const parts = node.of.map((child, index) => explainAt(child, ctx, [...path, index]));
    const truths = parts.map((part) => part.said);
    const said = node.kind === "all" ? everyTruth(truths) : someTruth(truths);
    // one part settles an `any` that holds and an `all` that does not; otherwise every one did
    const settled = node.kind === "any" ? said === true : said !== true;
    const deciding = settled ? parts.filter((part) => part.said === said).slice(0, 1) : parts;
    return { said, because: deciding.flatMap((part) => part.because) };
  }
  const said = truth(node, ctx, []);
  return { said, because: [{ node, path, held: said === true }] };
}

/** Every column of the stored row the operands of one leaf read. */
const operandColumns = (operands: readonly Operand[], patch: Row | undefined): readonly string[] =>
  operands.flatMap(operandParts).flatMap((part) => {
    if (part.of === "row") return [part.column];
    return part.of === "next" && cellIn(patch, part.column) === undefined ? [part.column] : [];
  });

/**
 * The columns of the stored row one leaf of a rule reads, for the write `patch` is: what an allow
 * rested on, asked of each leaf {@link explain} names. A leaf that reads the incoming write
 * first reads the row only where the write does not set the column.
 */
export function storedColumns(node: PolicyNode, patch: Row | undefined): readonly string[] {
  if ("column" in node) {
    const checksWritten = node.kind === "compare" || node.kind === "isIn";
    return checksWritten && cellIn(patch, node.column) !== undefined ? [] : [node.column];
  }
  switch (node.kind) {
    case "rowIs":
      return Object.keys(node.where);
    case "is": {
      const operands = node.right === undefined ? [node.left] : [node.left, node.right];
      return operandColumns(operands, patch);
    }
    case "changed":
      return node.columns.filter((column) => cellIn(patch, column) !== undefined);
    case "some":
    case "every":
      return [...operandColumns([node.list], patch), ...storedColumns(node.of, patch)];
    case "any":
    case "all":
      return node.of.flatMap((each) => storedColumns(each, patch));
    case "not":
      return storedColumns(node.of, patch);
    default:
      return [];
  }
}
