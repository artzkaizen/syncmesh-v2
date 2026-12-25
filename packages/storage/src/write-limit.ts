import type { StateLookup, ValidatorSchema } from "@syncmesh/engine";
import type { Change } from "@syncmesh/kernel";

import { goesWithParent } from "@syncmesh/engine";
import { TaggedError } from "@syncmesh/result";

/** One write carries more rows, or more bytes, than one write may. Nothing of it was written. */
export class WriteTooLarge extends TaggedError("WriteTooLarge")<{
  rows: number;
  bytes: number;
  message: string;
}> {}

/** The most one write may carry. Rows that go with one deleted beside them are not counted. */
export interface WriteLimit {
  readonly rows: number;
  readonly bytes: number;
}

/** The tables whose rows never leave the device that wrote them. */
export const localNames = (schema: ValidatorSchema | undefined): ReadonlySet<string> =>
  new Set(
    (schema?.entries ?? [])
      .filter((entry) => entry.partition === "local")
      .map((entry) => String(entry.table.name)),
  );

/** Whether a captured change is the delete of a row that goes with one deleted beside it. */
export const withParent = (
  schema: ValidatorSchema | undefined,
  change: Change,
  captured: readonly Change[],
  row: StateLookup["row"],
): boolean => {
  const entry = schema?.entries.find((each) => each.table.name === change.table);
  return entry !== undefined && goesWithParent(entry, change, captured, row);
};

/** What a write's values come to, near enough: as they are written, without the frame around them. */
const sizeInBytes = (change: Change): number => {
  const cells =
    change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : [];
  let size = String(change.key).length;
  for (const [column, value] of cells)
    size +=
      column.length +
      (value instanceof Uint8Array ? value.byteLength : JSON.stringify(value).length);
  return size;
};

/** Why a write carries too much to be one, before it is written; nothing for one that does not. */
export const tooLarge = (
  { limit, schema }: { readonly limit?: WriteLimit | undefined; readonly schema?: ValidatorSchema },
  captured: readonly Change[],
  row: StateLookup["row"],
): WriteTooLarge | undefined => {
  if (limit === undefined) return undefined;
  const own =
    captured.length <= limit.rows
      ? captured
      : captured.filter((change) => !withParent(schema, change, captured, row));
  const bytes = own.reduce((sum, change) => sum + sizeInBytes(change), 0);
  if (own.length <= limit.rows && bytes <= limit.bytes) return undefined;
  return new WriteTooLarge({
    rows: own.length,
    bytes,
    message: `one write carries at most ${String(limit.rows)} rows and ${String(limit.bytes)} bytes, and this one has ${String(own.length)} rows and ${String(bytes)} bytes: split it into several`,
  });
};
