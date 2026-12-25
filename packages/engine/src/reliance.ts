import type { ColumnName, RowKey, TableName } from "@syncmesh/kernel";

import { explain, resolveAllow, storedColumns } from "@syncmesh/policy";

import type { PolicyQuestion } from "./policy-why.js";

import { judgedOperations } from "./policy-why.js";

/** One cell a write's permission was read from. */
export interface ReliedCell {
  readonly table: TableName;
  readonly key: RowKey;
  readonly column: ColumnName;
}

/**
 * The columns of the stored row an allowed change rested on: the ones read by the leaves that
 * let it through, and none of a leaf that was not needed. Empty for a change of no stored row.
 */
export function reliedColumns(question: PolicyQuestion): readonly ColumnName[] {
  const { op, table, rules, context } = question;
  const { row, patch } = context;
  if (row === undefined) return [];
  const columns = new Set(
    judgedOperations(op, row, table).flatMap((as) =>
      explain(resolveAllow(rules.block, as), context).because.flatMap(({ node }) =>
        storedColumns(node, patch),
      ),
    ),
  );
  return [...row.keys()].filter((column) => columns.has(column));
}
