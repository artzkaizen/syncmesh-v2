import type { Result as ResultType } from "@syncmesh/result";
import type { InferInsertModel, Table as DrizzleTable } from "drizzle-orm";

import { Result, panic } from "@syncmesh/result";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { getColumns, getTableUniqueName } from "drizzle-orm";

import type { Imported, ImportedRow, SkippedRow } from "../data/import.js";
import type { Operate } from "./index.js";
import type { RuledSchema } from "./rules.js";

/** A Drizzle table, with the row an insert into it takes. */
export type ImportTable = DrizzleTable;

export interface ImportOptions {
  /**
   * Names the import, so that run again with the same rows in the same order it goes on after the
   * last batch that went in. The server keeps how far each has come, until it has ended.
   */
  readonly job?: string;
  /** What a row that does not fit does: ends the import, which is the default, or is left out and named. */
  readonly onError?: "stop" | "skip";
  /**
   * How much of the server's writing an import may take, from 0 to 1: at 0.5 it rests as long as
   * each batch took. All of it unless said.
   */
  readonly pace?: number;
}

/** The most rows one event carries. */
const BATCH = 1000;

const NOTHING: Imported = { rows: 0, events: 0, partitions: [], skipped: [] };

const rest = (after: Temporal.Duration): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, durationMs(after)));

const added = (sum: Imported, next: Imported): Imported => ({
  rows: sum.rows + next.rows,
  events: sum.events + next.events,
  partitions: [...new Set([...sum.partitions, ...next.partitions])],
  skipped: [...sum.skipped, ...next.skipped] satisfies readonly SkippedRow[],
});

/** The schema's own name for a Drizzle table. */
const tableName = (schema: RuledSchema, table: DrizzleTable): string => {
  const unique = getTableUniqueName(table);
  const entry = schema.entries.find(
    ({ table: each }) => (each.relation ?? `public.${each.name}`) === unique,
  );
  return entry === undefined
    ? panic(`server.import: the table "${unique}" is not one of the schema's tables`)
    : String(entry.table.name);
};

/**
 * A row as it is sent to wherever the server runs, which may be over HTTP: a date as the epoch
 * milliseconds a synced time column holds, whatever Drizzle reads that column back as.
 */
const portable = (row: ImportedRow): ImportedRow =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [
      name,
      value instanceof Date ? value.getTime() : value,
    ]),
  );

/** Reads rows as they come and sends them a batch at a time, wherever the server runs. */
export async function runImport<T extends DrizzleTable>(
  schema: RuledSchema,
  operate: Operate,
  table: T,
  rows: Iterable<InferInsertModel<T>> | AsyncIterable<InferInsertModel<T>>,
  { job, onError = "stop", pace = 1 }: ImportOptions = {},
): Promise<ResultType<Imported, Error>> {
  const name = tableName(schema, table);
  const known = new Set(Object.keys(getColumns(table)));
  const begun = job === undefined ? Result.ok(0) : await operate("rows.progress", { job });
  if (begun.isErr()) return Result.err(begun.error);
  const start = begun.value;
  let sum = NOTHING;
  let at = 0;
  let batch: ImportedRow[] = [];
  const send = async (): Promise<Error | undefined> => {
    if (batch.length === 0) return undefined;
    const began = Temporal.Now.instant();
    const done = await operate("rows.import", {
      table: name,
      rows: batch,
      onError,
      ...(job !== undefined && { job: { name: job, at } }),
    });
    if (done.isErr()) return done.error;
    sum = added(sum, done.value);
    batch = [];
    const took = began.until(Temporal.Now.instant()).total("milliseconds");
    if (pace > 0 && pace < 1)
      await rest(Temporal.Duration.from({ milliseconds: Math.ceil(took * (1 / pace - 1)) }));
    return undefined;
  };
  for await (const row of rows) {
    at += 1;
    if (at <= start) continue;
    // SAFETY: an insert of the table is an object of its columns; the server checks each value
    const given = row as ImportedRow;
    const odd = Object.keys(given).find((column) => !known.has(column));
    if (odd !== undefined) return Result.err(new Error(`${name} has no column "${odd}"`));
    batch.push(portable(given));
    if (batch.length < BATCH) continue;
    const failed = await send();
    if (failed !== undefined) return Result.err(failed);
  }
  const failed = await send();
  if (failed !== undefined) return Result.err(failed);
  if (job !== undefined) {
    // it ended: run under the same name again, it is a new import
    const ended = await operate("rows.import", {
      table: name,
      rows: [],
      onError,
      job: { name: job, at: 0 },
    });
    if (ended.isErr()) return Result.err(ended.error);
  }
  return Result.ok(sum);
}
