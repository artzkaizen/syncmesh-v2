import type { Change } from "@syncmesh/kernel";
import type { SchemaEntry } from "@syncmesh/schema";

import type { RowLookup } from "./validate.js";

/**
 * Whether a change deletes a row because the row it belongs with goes in the same write
 * (`follows`, plan/api-redesign.md, 15.5): whoever may delete a page deletes its blocks with it,
 * whoever wrote them. A row this device does not hold is believed of a write that takes such a
 * parent away: there is nothing here for it to remove.
 */
export function goesWithParent(
  { follows }: { readonly follows?: SchemaEntry["follows"] | undefined },
  change: Change,
  changes: readonly Change[],
  before: RowLookup,
): boolean {
  if (follows === undefined || change.kind !== "delete") return false;
  const row = before(change.table, change.key);
  const parent = row?.get(follows.column);
  return changes.some(
    (each) =>
      each.kind === "delete" &&
      each.table === follows.table &&
      (row === undefined || (parent !== null && each.key === String(parent))),
  );
}
