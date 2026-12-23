import type { Change, ColumnName, Row } from "@syncmesh/kernel";
import type { PolicyContext, PolicyNode } from "@syncmesh/policy";
import type { SchemaEntry } from "@syncmesh/schema";

import { NO_ROLES, evaluate, explain, storedColumns } from "@syncmesh/policy";
import { Result, omitUndefined } from "@syncmesh/result";
import { fileProblem, readFileRef } from "@syncmesh/schema";

import type { RowLookup } from "./validate.js";

import { CheckRefused } from "./errors.js";

/** A check is about the row alone: it is handed nobody. */
const NOBODY = { account: "", claims: {} };

const written = (change: Change): Row | undefined =>
  change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : undefined;

/** The first file a change writes that its column does not take; what the row claims of it is judged. */
function unfitFile(
  { files, table }: Pick<SchemaEntry, "files" | "table">,
  change: Change,
  patch: Row,
): CheckRefused | undefined {
  for (const [column, rules] of files ?? []) {
    const value = [...patch].find(([name]) => name === column)?.[1];
    if (value === undefined || value === null) continue;
    const ref = readFileRef(value);
    const why = ref === undefined ? "it does not hold a file" : fileProblem(rules, ref);
    if (why === undefined) continue;
    return new CheckRefused({
      table: String(table.name),
      key: change.kind === "unknown" ? "" : change.key,
      because: [],
      message: `${change.kind} on ${table.name} was refused: ${column}: ${why}`,
    });
  }
  return undefined;
}

/**
 * Whether a row still satisfies its table's `check` once a change is in it. It binds whoever
 * writes, the server included. A delete leaves no row to be true of, and what a document says is
 * not a rule's to read.
 */
export function checkRow(
  entry: Pick<SchemaEntry, "table" | "check" | "files">,
  change: Change,
  before: RowLookup,
  at: number | undefined,
): Result<void, CheckRefused> {
  const patch = written(change);
  const unfit = patch === undefined ? undefined : unfitFile(entry, change, patch);
  if (unfit !== undefined) return Result.err(unfit);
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
