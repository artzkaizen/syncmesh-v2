import type { ColumnName, PartitionKey, Procedure, Row, RowKey } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SchemaEntry, Table, WireRow } from "@syncmesh/schema";

import { canonicalJson, counterDelta, counterValue, nestedPartition } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { checkValue, rowKeyText, toWireRow } from "@syncmesh/schema";
import { readPlaces } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";

import { asError } from "../errors.js";
import { openImportJobs } from "./import-jobs.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
const IMPORT = "rows.import" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** A row could not be imported: which one, and why. */
export class ImportError extends TaggedError("ImportError")<{
  readonly table: string;
  /** The row's key; absent where the row has none. */
  readonly key?: string;
  /** How many rows went in before it. */
  readonly imported: number;
  message: string;
}> {}

/** One row that was left out, with `onError: "skip"`. */
export interface SkippedRow {
  readonly key: string | undefined;
  readonly message: string;
}

/** What an import, or one batch of it, did. */
export interface Imported {
  readonly rows: number;
  readonly events: number;
  readonly partitions: readonly string[];
  readonly skipped: readonly SkippedRow[];
}

/* oxlint-disable anti-slop/no-unknown-type-aliases, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- a file's rows are the app's own, keyed by its table's columns: each value is checked against its column here, which is the parse */
export type ImportedRow = Readonly<Record<string, unknown>>;

/** One batch: what it asks, and what is done where a row does not fit. */
export interface ImportBatch {
  readonly table: string;
  readonly rows: readonly ImportedRow[];
  readonly onError: "stop" | "skip";
  /** The import this batch is of, and how many rows of the file it has come through with it. */
  readonly job?: { readonly name: string; readonly at: number };
}

/** A row as it is written: its key, its partition, and its cells. */
interface ReadRow {
  readonly key: RowKey;
  readonly partition: PartitionKey | undefined;
  readonly cells: Row;
}

/** Where the rows a batch points at are, for a table whose rows another's place. */
type Places = ReadonlyMap<string, PartitionKey>;

/**
 * Which partition a row is in: the one its own columns name, the ids beside the ones the schema
 * leaves out, or the one the row it points at is in.
 */
const placeRow = (
  path: readonly string[],
  { table }: SchemaEntry,
  row: ImportedRow,
  places: Places,
): ResultType<PartitionKey | undefined, string> => {
  const own = table.partitionColumn;
  if (own === false) return Result.ok(undefined);
  if (own !== undefined && "through" in own) {
    const place = places.get(String(row[own.column]));
    return place === undefined
      ? Result.err(`its ${own.column} names no row of ${own.through.name}, which says where it is`)
      : Result.ok(place);
  }
  const ids = path.map((kind) => row[`${kind}Id`] ?? row[own?.name ?? ""]);
  const missing = ids.findIndex((id) => typeof id !== "string" || id === "");
  if (missing !== -1) return Result.err(`it does not say which ${path[missing] ?? ""} it is in`);
  const kind = path.at(-1) ?? "";
  return nestedPartition(kind, ids.map(String)).mapError((error) => error.message);
};

/** Reads where the rows a batch points at are; nothing for a table that says its own place. */
const readPointed = async (
  server: Pick<OperatedServer, "driver">,
  { partitionColumn: own }: Table,
  rows: readonly ImportedRow[],
): Promise<Places> =>
  own === undefined || own === false || !("through" in own)
    ? new Map()
    : readPlaces(server.driver, own.through, [
        ...new Set(rows.map((row) => String(row[own.column]))),
      ]);

/** A row whose counters are said as a table holds them, a total, in the form a counter is written in. */
const counted = (table: Table, row: ImportedRow): ImportedRow =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [
      name,
      typeof value === "number" && table.columns[name]?.def.merge === "counter"
        ? { "+": value }
        : value,
    ]),
  );

const readRow = (
  path: readonly string[],
  entry: SchemaEntry,
  given: ImportedRow,
  places: Places,
): ResultType<ReadRow, string> => {
  const table: Table = entry.table;
  const row = counted(table, given);
  for (const [name, column] of Object.entries(table.columns)) {
    if (row[name] === undefined) continue;
    const cell = toWireRow(table, { [name]: row[name] } as never)
      .values()
      .next().value;
    const fits = checkValue(column, cell);
    if (fits.isErr()) return Result.err(`${name}: ${fits.error.message}`);
  }
  return placeRow(path, entry, row, places).andThen((partition) =>
    rowKeyText(table, { ...row, _partition: partition } as WireRow)
      .mapError((error) => `it has no key: ${error.message}`)
      .andThen((key) =>
        key === ""
          ? Result.err("it has no key")
          : Result.ok({
              key: key as RowKey,
              partition,
              cells: toWireRow(table, row as never),
            }),
      ),
  );
};
/* oxlint-enable anti-slop/no-unknown-type-aliases, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/** The columns of an imported row that differ from the row as it stands. */
const changedCells = (table: Table, held: Row, next: Row): Row => {
  const changed = new Map<ColumnName, NonNullable<ReturnType<Row["get"]>> | null>();
  const counters = new Set(
    Object.entries(table.columns)
      .filter(([, column]) => column.def.merge === "counter")
      .map(([name]) => table.columnNames[name]),
  );
  for (const [column, value] of next) {
    const was = held.get(column) ?? null;
    const total = counters.has(column) ? counterDelta(value) : undefined;
    if (total !== undefined) {
      // what takes the counter from where it stands to the total in the file
      const step = total - counterValue(was);
      if (step !== 0) changed.set(column, { "+": step });
      continue;
    }
    const same =
      value instanceof Uint8Array || was instanceof Uint8Array
        ? String(value) === String(was)
        : canonicalJson(value) === canonicalJson(was);
    if (!same) changed.set(column, value);
  }
  return changed;
};

/** One partition's rows of a batch, as one event: a new key is an insert, a held one an update of what differs. */
async function writeRows(
  server: OperatedServer,
  table: Table,
  partition: PartitionKey | undefined,
  rows: readonly ReadRow[],
): Promise<ResultType<boolean, Error>> {
  const { engine } = server.mesh;
  if (partition !== undefined) await server.serve(partition);
  const plans = await engine.read(() =>
    rows.map(({ key, cells }) => {
      const held = engine.row(table.name, key);
      return { key, cells: held === undefined ? cells : changedCells(table, held, cells), held };
    }),
  );
  const moved = plans.filter(({ held, cells }) => held === undefined || cells.size > 0);
  if (moved.length === 0) return Result.ok(false);
  const written = await engine.mutate(
    IMPORT,
    (tx) => {
      for (const { key, cells, held } of moved)
        if (held === undefined) tx.insert(table.name, key, cells);
        else tx.update(table.name, key, cells);
    },
    { server: true, ...(partition !== undefined && { partition }) },
  );
  return written.isErr() ? Result.err(asError(written.error)) : Result.ok(true);
}

/** One partition's rows, written together; with `skip`, again without each row that did not fit. */
async function writeGroup(
  server: OperatedServer,
  table: Table,
  partition: PartitionKey | undefined,
  rows: readonly ReadRow[],
  onError: ImportBatch["onError"],
): Promise<{
  readonly rows: number;
  readonly events: number;
  readonly skipped: readonly SkippedRow[];
  readonly failed?: SkippedRow;
}> {
  const skipped: SkippedRow[] = [];
  let left = rows;
  while (left.length > 0) {
    const written = await writeRows(server, table, partition, left);
    if (written.isOk()) return { rows: left.length, events: written.value ? 1 : 0, skipped };
    const { error } = written;
    const key = "key" in error ? String(error.key) : undefined;
    const refusal = { key, message: error.message };
    if (onError === "stop" || key === undefined)
      return { rows: 0, events: 0, skipped, failed: refusal };
    skipped.push(refusal);
    left = left.filter((row) => row.key !== key);
  }
  return { rows: 0, events: 0, skipped };
}

/**
 * Imports one batch of a table's rows, as the server's own writes (plan/api-redesign.md, 15.6).
 * The file wins: a key that exists takes every column the row names and that differs. Each row is
 * held to its columns and to the table's `check`, and one that does not fit ends the batch where
 * it is, or is left out and named.
 */
export async function importBatch(
  server: OperatedServer,
  { table: name, rows, onError, job }: ImportBatch,
): Promise<ResultType<Imported, ImportError>> {
  const entry = server.schema.entries.find((each) => String(each.table.name) === name);
  const refused = (message: string, key?: string, imported = 0) =>
    Result.err(
      new ImportError({
        table: name,
        imported,
        message: `${name}${key === undefined ? "" : ` ${key}`}: ${message}`,
        ...(key !== undefined && { key }),
      }),
    );
  if (entry === undefined) return refused("the schema has no such table");
  const { table } = entry;
  const path = server.schema.kindPath(entry.partition);
  const skipped: SkippedRow[] = [];
  const groups = new Map<PartitionKey | undefined, ReadRow[]>();
  const places = await readPointed(server, table, rows);
  for (const row of rows) {
    const read = readRow(path, entry, row, places);
    const given = row[table.primaryKey];
    const key = given === undefined ? undefined : String(given);
    if (read.isErr()) {
      if (onError === "stop") return refused(read.error, key);
      skipped.push({ key, message: read.error });
      continue;
    }
    groups.set(read.value.partition, [...(groups.get(read.value.partition) ?? []), read.value]);
  }
  let [imported, events] = [0, 0];
  for (const [partition, group] of groups) {
    const wrote = await writeGroup(server, table, partition, group, onError);
    imported += wrote.rows;
    events += wrote.events;
    if (wrote.failed !== undefined)
      return refused(wrote.failed.message, wrote.failed.key, imported);
    skipped.push(...wrote.skipped);
  }
  if (job !== undefined) {
    const kept = await openImportJobs(server.driver).keep(job.name, job.at);
    if (kept.isErr()) return refused(kept.error.message, undefined, imported);
  }
  const partitions = [...groups.keys()].flatMap((each) => (each === undefined ? [] : [each]));
  return Result.ok({ rows: imported, events, partitions, skipped });
}
