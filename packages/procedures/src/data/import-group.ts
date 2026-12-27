import type { CellValue, JsonValue, PartitionKey, RowKey } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { FileRef, SchemaEntry, WireRow } from "@syncmesh/schema";

import { partitionKind } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { readFileRef, rowKeyText } from "@syncmesh/schema";
import { bytesToHex, cellToCbor, encodeCbor, sha256 } from "@syncmesh/wire";

import type { OperatedServer } from "../operations/node.js";
import type { GroupDocument, GroupUnreadable, ReadGroupRows } from "./group-bytes.js";
import type { ImportedRow, SkippedRow } from "./import.js";

import { asError } from "../errors.js";
import { openMemory } from "../install-memory.js";
import { readGroupRows } from "./group-bytes.js";
import { importBatch } from "./import.js";

/** A group's rows cannot be taken in as they were asked to be. */
export class GroupNotImported extends TaggedError("GroupNotImported")<{ message: string }> {}

/** What an import of a group asks. */
export interface GroupImport {
  readonly bytes: Uint8Array;
  readonly into: PartitionKey;
  /** Who each of the group's people is here, by the id the group knew them by. */
  readonly users: Readonly<Record<string, string>>;
}

/** What came of it. */
export interface GroupImported {
  readonly name: string;
  readonly rows: number;
  readonly documents: number;
  /** Rows and documents that did not fit, and why. */
  readonly skipped: readonly (SkippedRow & { readonly table: string })[];
  /** The people `users` did not name: their rows still say the id the group knew them by. */
  readonly unnamed: readonly string[];
  /** The files the rows name. Their bytes are on the phones, and are put again from one of them. */
  readonly files: readonly FileRef[];
}

/** What the server took of a group before: into which partition, and a digest of every value. */
interface Taken {
  readonly into: string;
  readonly at: number;
  readonly cells: Readonly<Record<string, string>>;
}

/** The most rows one event carries. */
const BATCH = 1000;

const refused = (message: string) => Result.err(new GroupNotImported({ message }));
const cellName = (table: string, key: string, column: string): string =>
  JSON.stringify([table, key, column]);
const rowName = (table: string, key: string): string => JSON.stringify([table, key]);
const digest = (value: CellValue): string =>
  bytesToHex(sha256(encodeCbor(cellToCbor(value)))).slice(0, 16);

/** A value with every id the group made up as the id its person has here. */
const renamed = (users: GroupImport["users"]) => {
  const swap = (value: JsonValue): JsonValue => {
    /* oxlint-disable anti-slop/no-runtime-typeof -- a cell's own JSON, walked */
    if (typeof value === "string") return users[value] ?? value;
    if (typeof value !== "object" || value === null) return value;
    /* oxlint-enable anti-slop/no-runtime-typeof */
    if (Array.isArray(value)) return value.map(swap);
    return Object.fromEntries(Object.entries(value).map(([name, held]) => [name, swap(held)]));
  };
  return (value: CellValue): CellValue => (value instanceof Uint8Array ? value : swap(value));
};

/** The tables a group's rows are in, the ones others point at first. */
const groupTables = ({ schema }: OperatedServer, kind: string): readonly SchemaEntry[] => {
  const entries = schema.entries.filter((entry) => entry.partition === kind);
  const points = ({ table: { partitionColumn: own } }: SchemaEntry): boolean =>
    own !== undefined && own !== false && "through" in own;
  return [...entries.filter((each) => !points(each)), ...entries.filter(points)];
};

/** The columns whose value is a document's, or worked out from one: no row says them. */
const documentColumns = ({ table }: SchemaEntry): ReadonlySet<string> =>
  new Set(
    Object.entries(table.columns).flatMap(([name, { def }]) =>
      def.doc !== undefined || def.derived !== undefined ? [name] : [],
    ),
  );

/** One row as it is written here: under the names its people have, and the key those give it. */
interface NewsRow {
  /** Its key in the group, which its documents are under. */
  readonly was: string;
  readonly key: RowKey;
  readonly fresh: boolean;
  readonly row: ImportedRow;
}

/** What one table of a group is taken in by. */
interface Taking {
  readonly given: ReadGroupRows;
  readonly known: Taken | undefined;
  readonly into: PartitionKey;
  readonly rename: (value: CellValue) => CellValue;
}

/**
 * What of a table's rows is news: everything the first time, and after that the values that
 * changed on the phones since. A row that was taken before and is gone here stays gone.
 */
async function news(
  { mesh }: OperatedServer,
  entry: SchemaEntry,
  { given, known, into, rename }: Taking,
) {
  const { table } = entry;
  const left = documentColumns(entry);
  const kind = partitionKind(into);
  const own = { [`${kind}Id`]: into.slice(kind.length + 1) };
  const keyed = new Set([
    table.primaryKey,
    ...(table.keyColumns ?? []).flatMap(({ holds }) => ("column" in holds ? [holds.column] : [])),
  ]);
  const cells: Record<string, string> = {};
  const rows = await mesh.engine.read(() =>
    (given.tables[table.name] ?? []).flatMap(([was, said]): readonly NewsRow[] => {
      const columns = Object.entries(said)
        .filter(([name]) => !left.has(name))
        .map(([name, value]) => [name, rename(value)] as const);
      // SAFETY: the row's columns by the schema's names, with where it is beside them
      const whole = { ...Object.fromEntries(columns), _partition: into } as WireRow;
      const key = rowKeyText(table, whole).unwrapOr(undefined);
      if (key === undefined) return [];
      const changed = columns.filter(([name, value]) => {
        const [at, now] = [cellName(table.name, was, name), digest(value)];
        cells[at] = now;
        return known?.cells[at] !== now;
      });
      const fresh = !columns.some(([name]) => known?.cells[cellName(table.name, was, name)]);
      // SAFETY: a row's key is its own text
      const at = key as RowKey;
      if (changed.length === 0 || (!fresh && mesh.engine.row(table.name, at) === undefined))
        return [];
      const news = fresh
        ? columns
        : columns.filter((each) => keyed.has(each[0]) || changed.includes(each));
      return [{ was, key: at, fresh, row: { ...Object.fromEntries(news), ...own } }];
    }),
  );
  return { rows, cells };
}

/** Each document of a row that is new here, started from what it was in the group. */
async function startDocuments(
  { mesh }: OperatedServer,
  into: PartitionKey,
  documents: readonly GroupDocument[],
) {
  const skipped: GroupImported["skipped"][number][] = [];
  let count = 0;
  for (const { table, key, column, snapshot } of documents) {
    const { docs } = mesh;
    const started =
      docs === undefined
        ? Result.err(new Error("this server runs no document library"))
        : await docs.mutate(
            // SAFETY: a procedure is a `table.op` label
            "rows.import" as Parameters<typeof docs.mutate>[0],
            (_tx, writes) =>
              // SAFETY: the names were read off the schema where the group was written
              writes.replace(
                { table, key, column } as Parameters<typeof writes.replace>[0],
                snapshot,
              ),
            { server: true, partition: into },
          );
    if (started.isOk()) count += 1;
    else skipped.push({ table, key, message: `${column}: ${asError(started.error).message}` });
  }
  return { count, skipped };
}

/** What the server took of this group before, or why it cannot take this copy of it. */
const takenBefore = (
  kept: string | undefined,
  { name, partition, at }: ReadGroupRows,
  into: PartitionKey,
): ResultType<Taken | undefined, GroupNotImported> => {
  if (partition !== partitionKind(into))
    return refused(`${name} is a ${partition}, and ${into} is not one`);
  if (kept === undefined) return Result.ok(undefined);
  // SAFETY: only `importGroup` writes this key, in this form
  const known = JSON.parse(kept) as Taken;
  if (known.into !== into) return refused(`${name} was taken into ${known.into} already`);
  return known.at > at.epochMilliseconds
    ? refused(`a later copy of ${name} was taken already`)
    : Result.ok(known);
};

/** The files some rows name. */
const namedFiles = ({ files }: SchemaEntry, rows: ReadGroupRows["tables"][string]) =>
  rows.flatMap(([, row]) =>
    [...(files?.keys() ?? [])].flatMap((column) => readFileRef(row[column]) ?? []),
  );

/** Every table of the group, taken in as the server's own rows. */
async function takeTables(server: OperatedServer, taking: Taking) {
  const { given, into } = taking;
  const skipped: GroupImported["skipped"][number][] = [];
  const files = new Map<string, FileRef>();
  const cells: Record<string, string> = {};
  /** Where each new row is here, by its table and its key in the group. */
  const placed = new Map<string, RowKey>();
  let rows = 0;
  for (const entry of groupTables(server, partitionKind(into))) {
    const { name } = entry.table;
    const found = await news(server, entry, taking);
    Object.assign(cells, found.cells);
    for (const { was, key, fresh } of found.rows) if (fresh) placed.set(rowName(name, was), key);
    for (const ref of namedFiles(entry, given.tables[name] ?? [])) files.set(ref.hash, ref);
    for (let at = 0; at < found.rows.length; at += BATCH) {
      const batch = found.rows.slice(at, at + BATCH).map(({ row }) => row);
      const done = await importBatch(server, { table: name, rows: batch, onError: "skip" });
      if (done.isErr()) return Result.err(done.error);
      rows += done.value.rows;
      skipped.push(...done.value.skipped.map((each) => ({ ...each, table: name })));
    }
  }
  const documents = given.documents.flatMap((each) => {
    const key = placed.get(rowName(each.table, each.key));
    return key === undefined ? [] : [{ ...each, key }];
  });
  return Result.ok({ rows, cells, skipped, documents, files: [...files.values()] });
}

/**
 * Takes the rows of a group that had no server into one of this server's partitions, as the
 * server's own writes. Asked again with a later copy, it takes what changed on the phones since,
 * and leaves the rest as it is here.
 */
export async function importGroup(
  server: OperatedServer,
  { bytes, into, users }: GroupImport,
): Promise<ResultType<GroupImported, GroupNotImported | GroupUnreadable>> {
  const read = readGroupRows(bytes);
  if (read.isErr()) return Result.err(read.error);
  const given = read.value;
  const memory = openMemory(server.driver);
  const slot = `group.${given.recovery}`;
  const kept = await memory.read(slot);
  if (kept.isErr()) return refused(kept.error.message);
  const known = takenBefore(kept.value, given, into);
  if (known.isErr()) return Result.err(known.error);
  await server.serve(into);
  const taking = { given, known: known.value, into, rename: renamed(users) };
  const took = await takeTables(server, taking);
  if (took.isErr()) return refused(took.error.message);
  const { rows, cells, skipped, documents, files } = took.value;
  const started = await startDocuments(server, into, documents);
  // kept last: one that stopped halfway is asked again, and finds its rows as it left them
  const taken: Taken = { into, at: given.at.epochMilliseconds, cells };
  const written = await memory.keep(slot, JSON.stringify(taken));
  return written.isErr()
    ? refused(written.error.message)
    : Result.ok({
        name: given.name,
        rows,
        documents: started.count,
        skipped: [...skipped, ...started.skipped],
        unnamed: given.people.filter((person) => users[person] === undefined),
        files,
      });
}
