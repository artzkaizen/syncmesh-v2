import type { RowWrite } from "@syncmesh/engine";
import type { CellValue, ColumnName, PartitionKey, Procedure } from "@syncmesh/kernel";
import type { Act, ActStore } from "@syncmesh/storage";

import { isVisible, recordRow } from "@syncmesh/kernel";
import { loadRows } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";

import { asError } from "../errors.js";
import { writeKeys } from "./collect.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label, and a clear's column was read off the table's own names */
const CLEAR = "rows.clear" as Procedure;
const LIFT = "rows.lift" as Procedure;
const cellName = (name: string) => name as ColumnName;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The clears of an act in one partition, each row's columns by their database names. */
const clearsIn = ({ schema }: OperatedServer, act: Act, partition: PartitionKey | undefined) =>
  act.clears
    .filter((each) => each.partition === partition)
    .map(({ table, key, columns }) => {
      const entry = schema.entries.find((each) => each.table.name === table);
      const stored = columns.map((name) => entry?.table.columnNames[name] ?? cellName(name));
      return { table, key, stored, emptied: entry?.userData?.clear ?? {}, columns };
    });

/** The server's own writes over the columns an act empties, or puts back. */
export async function writeClears(
  server: OperatedServer,
  act: Act,
  value: (row: string, column: ColumnName, name: string, emptied: CellValue) => CellValue,
): Promise<void> {
  for (const partition of new Set(act.clears.map((each) => each.partition))) {
    if (partition !== undefined) await server.serve(partition);
    const written = await server.mesh.engine.mutate(
      CLEAR,
      (tx) => {
        for (const { table, key, stored, emptied, columns } of clearsIn(server, act, partition)) {
          const [[named] = []] = [...writeKeys([[table, [key]]])];
          const [at] = [
            ...(writeKeys([[table, [key]]])
              .values()
              .next().value ?? []),
          ];
          if (named === undefined || at === undefined) continue;
          tx.update(
            named,
            at,
            new Map(
              stored.map((column, index) => {
                const name = columns[index] ?? "";
                return [column, value(`${table} ${key}`, column, name, emptied[name] ?? null)];
              }),
            ),
          );
        }
      },
      { server: true, ...(partition !== undefined && { partition }) },
    );
    if (written.isErr()) throw asError(written.error);
  }
}

/** What the server keeps of an act's rows. */
export const kept = async (server: OperatedServer, act: Act): Promise<readonly RowWrite[]> => {
  const keys = new Map<string, string[]>();
  for (const { keys: named } of act.rows)
    for (const [table, set] of Object.entries(named))
      keys.set(table, [...(keys.get(table) ?? []), ...set]);
  return (await loadRows(server.driver, writeKeys(keys))).unwrap();
};

/** Brings back what a restriction set aside, as the server's own inserts. */
export async function putBack(server: OperatedServer, store: ActStore, act: Act): Promise<void> {
  const erased = new Set(
    (await store.all())
      .filter((each) => each.kind === "erased" && each.state !== "ended")
      .flatMap(({ rows }) =>
        rows.flatMap(({ keys }) =>
          Object.entries(keys).flatMap(([table, set]) => set.map((key) => `${table} ${key}`)),
        ),
      ),
  );
  const cleared = new Set(act.clears.map(({ table, key }) => `${table} ${key}`));
  const aside = await store.aside(act.id);
  // once destroyed it is not brought back, whichever of the two was asked for later
  const back = aside.filter(
    ({ table, key, record }) =>
      isVisible(record) && !erased.has(`${table} ${key}`) && !cleared.has(`${table} ${key}`),
  );
  for (const partition of new Set(back.map(({ record }) => record.partition))) {
    if (partition !== undefined) await server.serve(partition);
    const written = await server.mesh.engine.mutate(
      LIFT,
      (tx) => {
        for (const { table, key, record } of back)
          if (record.partition === partition) tx.insert(table, key, recordRow(record));
      },
      { server: true, ...(partition !== undefined && { partition }) },
    );
    if (written.isErr()) throw asError(written.error);
  }
  const values = new Map(aside.map((row) => [`${row.table} ${row.key}`, recordRow(row.record)]));
  await writeClears(server, act, (row, column) => values.get(row)?.get(column) ?? null);
}
