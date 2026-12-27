import type { RowWrite, Tx } from "@syncmesh/engine";
import type {
  CellValue,
  ColumnName,
  PartitionKey,
  Procedure,
  Row,
  RowKey,
  TableName,
} from "@syncmesh/kernel";
import type { MovedRows } from "@syncmesh/storage";

import { isVisible, recordRow } from "@syncmesh/kernel";
import { RESERVED, readFileRef } from "@syncmesh/schema";
import { loadRows } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";

import { withFollowers, writeKeys } from "../duties/collect.js";
import { asError } from "../errors.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label, and the reserved table's own columns and keys are fixed by this module */
const MOVE = "rows.move" as Procedure;
const column = (name: string) => name as ColumnName;
const rowKey = (key: string) => key as RowKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The most rows one signed write moves. */
const MOST = 200;

const batches = (rows: readonly RowWrite[]): readonly (readonly RowWrite[])[] =>
  Array.from({ length: Math.ceil(rows.length / MOST) }, (_, at) =>
    rows.slice(at * MOST, (at + 1) * MOST),
  );

/** What is moved, and between which two partitions. */
export interface Carried {
  readonly id: string;
  readonly from: PartitionKey;
  readonly to: PartitionKey;
}

/** Some rows and everything that belongs with them, as they stand in one partition. */
export async function gather(
  server: Pick<OperatedServer, "schema" | "driver">,
  rows: readonly (readonly [TableName, RowKey])[],
  from: PartitionKey,
): Promise<readonly RowWrite[]> {
  const keys = new Map<string, Set<string>>();
  for (const [table, key] of rows) keys.set(table, (keys.get(table) ?? new Set()).add(key));
  await withFollowers(server, keys);
  const held = (await loadRows(server.driver, writeKeys(keys))).unwrap();
  return held.filter(({ record }) => record.partition === from && isVisible(record));
}

/** The act that says where some rows are, as the change both partitions are told it by. */
const place = (
  tx: Tx,
  { id, to }: Carried,
  at: PartitionKey,
  part: number,
  rows: readonly RowWrite[],
) => {
  const named: Record<string, string[]> = {};
  for (const { table, key } of rows) (named[table] ??= []).push(key);
  const key = `${id}/${at}/${part}`;
  tx.insert(
    RESERVED.placed,
    rowKey(key),
    new Map<ColumnName, CellValue>([
      [column("id"), key],
      [column("to"), to],
      [column("rows"), named],
    ]),
  );
};

/** A row's own values: a document is carried as a document, and what is worked out of one is worked out again. */
const values = ({ schema }: Pick<OperatedServer, "schema">, { table, record }: RowWrite): Row => {
  const entry = schema.entries.find((each) => each.table.name === table);
  const left = new Set(
    Object.entries(entry?.table.columns ?? {}).flatMap(([name, { def }]) => {
      const stored = entry?.table.columnNames[name];
      return stored !== undefined && (def.doc !== undefined || def.derived !== undefined)
        ? [stored]
        : [];
    }),
  );
  return new Map([...recordRow(record)].filter(([name]) => !left.has(name)));
};

/** Each document of some rows, as the bytes a new one starts from. */
async function documents({ mesh, schema }: OperatedServer, rows: readonly RowWrite[]) {
  const found = [];
  for (const { table, key, record } of rows)
    for (const { column: name } of schema.docs?.get(table) ?? []) {
      // a document nobody opened has nothing to carry
      if (!record.cells.has(name) && mesh.docs === undefined) continue;
      if (mesh.docs === undefined)
        throw new Error(
          "this server runs no document library, so a row that holds one stays where it is",
        );
      const address = { table, key, column: name };
      const snapshot = await mesh.docs.snapshot(address);
      if (snapshot.isErr()) throw asError(snapshot.error);
      found.push({ address, snapshot: snapshot.value });
    }
  return found;
}

/** Writes what moves into the partition it goes to: whole, with where it is from now on. */
async function arrive(
  server: OperatedServer,
  carried: Carried,
  rows: readonly RowWrite[],
  docs: Awaited<ReturnType<typeof documents>>,
): Promise<void> {
  const { mesh } = server;
  const { to } = carried;
  const options = { server: true, partition: to } as const;
  for (const [part, some] of batches(rows).entries()) {
    const fill = (tx: Tx): void => {
      place(tx, carried, to, part, some);
      for (const row of some) tx.insert(row.table, row.key, values(server, row));
    };
    const here = docs.filter(({ address }) =>
      some.some(({ table, key }) => table === address.table && key === address.key),
    );
    const written =
      mesh.docs === undefined || here.length === 0
        ? await mesh.engine.mutate(MOVE, fill, options)
        : await mesh.docs.mutate(
            MOVE,
            (tx, writes) => {
              fill(tx);
              for (const { address, snapshot } of here) writes.replace(address, snapshot);
            },
            options,
          );
    if (written.isErr()) throw asError(written.error);
  }
}

/** Has the partition some rows went to keep each file they name. */
async function shareFiles(
  { schema, files }: OperatedServer,
  { from, to }: Carried,
  rows: readonly RowWrite[],
): Promise<void> {
  for (const { table, record } of rows) {
    const held = schema.entries.find((each) => each.table.name === table)?.files;
    if (held === undefined) continue;
    for (const [name, { value }] of record.cells) {
      const ref = held.has(name) ? readFileRef(value) : undefined;
      if (ref !== undefined) await files.share(ref.hash, from, to);
    }
  }
}

/**
 * Moves rows from one partition to another: they leave the one and arrive whole in the other,
 * under the same keys. What moves is kept first, so a move a stop interrupted is finished by the
 * next start. Answers whether there was anything to move.
 */
export async function carry(
  server: OperatedServer,
  moved: MovedRows,
  carried: Carried,
  asked: readonly (readonly [TableName, RowKey])[],
): Promise<boolean> {
  const { mesh, driver, serve, now } = server;
  const { id, from, to } = carried;
  const begun = await moved.rows(id);
  const rows = begun.length > 0 ? begun : await gather(server, asked, from);
  if (rows.length === 0) return false;
  await serve(from);
  await serve(to);
  // read while they are still where they were
  const docs = await documents(server, rows);
  if (begun.length === 0) await moved.keep(id, rows, now().epochMilliseconds);
  const keys = new Map<string, string[]>();
  for (const { table, key } of rows) keys.set(table, [...(keys.get(table) ?? []), key]);
  const standing = async () =>
    new Map(
      (await loadRows(driver, writeKeys(keys)))
        .unwrap()
        .map((row) => [`${row.table} ${row.key}`, row.record]),
    );
  const before = await standing();
  const leaving = rows.filter(({ table, key }) => {
    const record = before.get(`${table} ${key}`);
    return record !== undefined && record.partition === from && isVisible(record);
  });
  for (const [part, some] of batches(leaving).entries()) {
    const written = await mesh.engine.mutate(
      MOVE,
      (tx) => {
        place(tx, carried, from, part, some);
        for (const { table, key } of some) tx.delete(table, key);
      },
      { server: true, partition: from },
    );
    if (written.isErr()) {
      if (part === 0) await moved.forget({ move: id });
      throw asError(written.error);
    }
  }
  await shareFiles(server, carried, rows);
  const after = await standing();
  await arrive(
    server,
    carried,
    rows.filter(({ table, key }) => {
      const record = after.get(`${table} ${key}`);
      return record === undefined || !isVisible(record);
    }),
    docs,
  );
  return true;
}
