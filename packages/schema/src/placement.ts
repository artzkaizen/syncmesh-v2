import { panic } from "@syncmesh/result";

import type { DrizzleTableLike } from "./drizzle-source.js";
import type { Columns, TableStorage } from "./table.js";

import { bindSource, readRuntime } from "./drizzle-source.js";
import { deviceOnly, everyone, isPlaced, personal, type Partition } from "./partition.js";

/** A table entry's partition as the manifest names it, whichever column holds its id. */
export const entryPartition = (written: Partition): Partition =>
  isPlaced(written) ? written.placed.partition : written;

type DrizzleColumns = ReturnType<typeof readRuntime>["columns"];

/**
 * The key of the Drizzle column that holds the partition's id: the one `.column(…)` named, or
 * `<partition>Id`. `undefined` for `everyone` and `deviceOnly`, which have one instance and so
 * no id to hold.
 */
function partitionKey(name: string, drizzle: DrizzleColumns, written: Partition) {
  const kind = entryPartition(written);
  if (kind === everyone || kind === deviceOnly) return undefined;
  if (isPlaced(written)) {
    const { column } = written.placed;
    // SAFETY: a Drizzle column is the same object in its table's runtime map; identity is the test
    const found = Object.entries(drizzle).find(([, info]) => info === (column as object));
    if (found !== undefined) return found[0];
    return panic(`${name}: ${kind.name}.column(…) names a column of another table`);
  }
  const key = `${kind.name}Id`;
  if (Object.hasOwn(drizzle, key)) return key;
  return panic(
    kind === personal
      ? `${name}: a table in \`personal\` keeps its user's id in a column named userId, and this table has none`
      : `${name}: a table in the partition "${kind.name}" keeps that partition's id in a column named ${key}, and this table has none. Add the column, or name the one it has: partition: ${kind.name}.column(…)`,
  );
}

/** The column that holds the partition's id, checked: text, and not the key. */
function partitionColumn(name: string, key: string, columns: Columns) {
  const def = columns[key]?.def;
  if (def?.primaryKey === true)
    panic(`${name}.${key}: the primary key cannot also hold the partition's id`);
  if (def?.kind !== "text" && def?.kind !== "uuid")
    panic(
      `${name}.${key}: the column that holds the partition's id is text or uuid, not ${String(def?.kind)}`,
    );
}

/** A plain Drizzle table as a schema stores it: its columns without the partition's, and where each is kept. */
export interface PlacedTable {
  readonly columns: Columns;
  readonly storage: TableStorage;
  /** The key of the column that holds the partition's id; a rule and a write never name it. */
  readonly partitionKey: string | undefined;
}

/**
 * Splits a declared table's columns into what syncs and where it is stored. The column that
 * holds the partition's id is the app's and is filled by syncmesh, so it is no column of the
 * schema; every other column is stored under its Drizzle database name.
 *
 * @param columns the table's columns by the frozen mapping, every one of them
 */
export function placeTable(
  name: string,
  drizzle: DrizzleTableLike,
  written: Partition,
  columns: Columns,
): PlacedTable {
  const runtime = readRuntime(drizzle);
  const key = partitionKey(name, runtime.columns, written);
  const named = Object.entries(runtime.columns).filter(([at]) => at !== key);
  const renamed = named.filter(([at, info]) => info.name !== at);
  const storage = {
    partitionColumn: false,
    ...(renamed.length > 0 && {
      databaseNames: Object.fromEntries(renamed.map(([at, info]) => [at, info.name])),
    }),
  } satisfies TableStorage;
  if (key === undefined) return { columns, storage, partitionKey: key };
  partitionColumn(name, key, columns);
  const synced = Object.fromEntries(Object.entries(columns).filter(([at]) => at !== key));
  bindSource(synced, runtime.schema, runtime.name);
  const held = { kind: entryPartition(written).name, name: runtime.columns[key]?.name ?? key };
  return { columns: synced, storage: { ...storage, partitionColumn: held }, partitionKey: key };
}
