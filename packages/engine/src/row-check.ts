import type { Change, ColumnName, Row } from "@syncmesh/kernel";
import type { PolicyContext, PolicyNode } from "@syncmesh/policy";
import type { Table } from "@syncmesh/schema";

import { NO_ROLES, evaluate, explain, storedColumns } from "@syncmesh/policy";
import { Result, omitUndefined } from "@syncmesh/result";

import type { RowLookup } from "./validate.js";

import { CheckRefused } from "./errors.js";

/** A check is about the row alone: it is handed nobody. */
const NOBODY = { account: "", claims: {} };

const written = (change: Change): Row | undefined =>
  change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : undefined;

/**
 * Whether a row still satisfies its table's `check` once a change is in it. It binds whoever
 * writes, the server included. A delete leaves no row to be true of, and what a document says is
 * not a rule's to read.
 */
export function checkRow(
  entry: { readonly table: Table; readonly check?: PolicyNode },
  change: Change,
  before: RowLookup,
  at: number | undefined,
): Result<void, CheckRefused> {
  const patch = written(change);
  if (entry.check === undefined || patch === undefined || change.kind === "unknown")
    return Result.ok(undefined);
  const context: PolicyContext = {
    grant: NOBODY,
    roles: NO_ROLES,
    patch,
    ...omitUndefined({ row: before(change.table, change.key), at }),
  };
  if (evaluate(entry.check, context)) return Result.ok(undefined);
  const table = String(entry.table.name);
  return Result.err(
    new CheckRefused({
      table,
      key: change.key,
      because: explain(entry.check, context).because,
      message: `${change.kind} on ${table} would leave a row its check refuses`,
    }),
  );
}

/** The stored columns a table's check reads beside the ones a change writes. */
export function checkedColumns(
  check: PolicyNode | undefined,
  change: Change,
  before: RowLookup,
): readonly ColumnName[] {
  const patch = written(change);
  if (check === undefined || patch === undefined || change.kind === "unknown") return [];
  const read = new Set(storedColumns(check, patch));
  return [...(before(change.table, change.key)?.keys() ?? [])].filter((column) => read.has(column));
}
