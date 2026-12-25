import type {
  Change,
  PartitionKey,
  Row,
  RowKey,
  SyncEvent,
  TableName,
  TableState,
} from "@syncmesh/kernel";

import { recordRow } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";

import type { StateLookup } from "./validate.js";

import { column } from "./authority.js";
import { RowWithheld } from "./errors.js";

/** Why rows are out of use: they are gone for good, or nobody may use them for now. */
export type WithheldKind = "erased" | "restricted";

/**
 * One signed act of the key holder that puts rows out of use in one partition
 * (plan/api-redesign.md, 15.5 and 15.14): on every device that holds it they are in no query, and
 * a write to one of them is refused.
 */
export interface Withheld {
  readonly kind: WithheldKind;
  /** When it was made, in milliseconds. */
  readonly at: number;
  readonly rows: RowKeys;
  /** The whole partition is out of use, and takes no write at all. */
  readonly whole: boolean;
  /** It was taken back: the rows are in use again. */
  readonly ended: boolean;
  /** The values are gone from the key holder too, and every device drops what it has of them. */
  readonly destroyed: boolean;
  /** What stands in the log for each write that touched them, signed, for a device that has the write. */
  readonly blanks: Uint8Array | undefined;
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- a reserved row's cells, whose kinds the schema check proved when it was written; a table and a key are their own text */
/** Rows by table and key. */
export type RowKeys = ReadonlyMap<TableName, ReadonlySet<RowKey>>;

/** The rows a reserved row names, as its cell holds them: keys by table. */
export const readKeys = (cell: ReturnType<Row["get"]>): RowKeys => {
  if (typeof cell !== "object" || cell === null || cell instanceof Uint8Array) return new Map();
  return new Map(
    Object.entries(cell).map(([table, keys]) => [
      table as TableName,
      new Set((Array.isArray(keys) ? keys : []).map((key) => String(key) as RowKey)),
    ]),
  );
};

/** An act read from its row's cells; nothing for a row that is not one. */
export function readWithheld(row: Row | undefined): Withheld | undefined {
  const kind = row?.get(column("kind"));
  if (row === undefined || (kind !== "erased" && kind !== "restricted")) return undefined;
  const blanks = row.get(column("blanks"));
  return {
    kind,
    at: Number(row.get(column("at")) ?? 0),
    rows: readKeys(row.get(column("rows"))),
    whole: row.get(column("whole")) === 1,
    ended: row.get(column("ended")) === 1,
    destroyed: row.get(column("destroyed")) === 1,
    blanks: blanks instanceof Uint8Array ? blanks : undefined,
  };
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/** The rows a change to the table of acts names, which it hides or brings back; none for any other. */
export const withheldBy = (change: Change): Withheld["rows"] => {
  if (change.table !== RESERVED.withheld || change.kind !== "insert") return new Map();
  return readWithheld(change.row)?.rows ?? new Map();
};

/** What the acts that name one row, or one partition, say together. */
type Hold = Pick<Withheld, "kind" | "at">;

interface Index {
  readonly rows: ReadonlyMap<string, Hold>;
  readonly whole: ReadonlyMap<string, Hold>;
}

/** Two acts on one row as one: it is out of use from the first of them, and an erasure is for good. */
const together = (a: Hold | undefined, b: Hold | undefined): Hold | undefined => {
  if (a === undefined || b === undefined) return a ?? b;
  const erased = a.kind === "erased" || b.kind === "erased";
  return { kind: erased ? "erased" : "restricted", at: Math.min(a.at, b.at) };
};

const slot = (table: string, key: string): string => `${table}\u0000${key}`;

/** By the table's own identity, which stays until an act is folded. */
const indexed = new WeakMap<TableState, Index>();

const indexOf = (records: TableState): Index => {
  const held = indexed.get(records);
  if (held !== undefined) return held;
  const rows = new Map<string, Hold>();
  const whole = new Map<string, Hold>();
  for (const record of records.values()) {
    const act = readWithheld(recordRow(record));
    if (act === undefined || act.ended) continue;
    if (act.whole && record.partition !== undefined)
      whole.set(record.partition, together(whole.get(record.partition), act) ?? act);
    for (const [table, keys] of act.rows)
      for (const key of keys) {
        const at = slot(table, key);
        rows.set(at, together(rows.get(at), act) ?? act);
      }
  }
  const index = { rows, whole };
  indexed.set(records, index);
  return index;
};

/** Whether a write touches a row that is out of use, whatever else it waits for. */
export const touchesWithheld = (
  records: TableState | undefined,
  event: Pick<SyncEvent, "changes" | "partition">,
): boolean =>
  event.changes.some(
    (change) =>
      checkWithheld(change, event.partition, undefined, { records: () => records }, true) !==
      undefined,
  );

/**
 * Whether a change touches a row the key holder put out of use. The key holder refuses every such
 * write. Another device refuses the ones made after: one made before may be on its way to be
 * ruled out, and until then the row it wrote is hidden here as it is everywhere.
 */
export function checkWithheld(
  change: Change,
  partition: PartitionKey | undefined,
  made: number | undefined,
  before: Pick<StateLookup, "records">,
  holder: boolean,
): RowWithheld | undefined {
  const records = before.records?.(RESERVED.withheld);
  if (records === undefined || records.size === 0) return undefined;
  const { rows, whole } = indexOf(records);
  const act = together(
    rows.get(slot(change.table, change.key)),
    partition === undefined ? undefined : whole.get(partition),
  );
  if (act === undefined || (!holder && made !== undefined && made <= act.at)) return undefined;
  return new RowWithheld({
    table: String(change.table),
    key: change.key,
    kind: act.kind,
    message:
      act.kind === "erased"
        ? `this row of ${change.table} was erased`
        : `this row of ${change.table} is restricted, and nobody may use it until that is lifted`,
  });
}
