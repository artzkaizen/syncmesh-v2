import { panic } from "@syncmesh/result";

import type { DrizzleTableLike } from "./drizzle-source.js";
import type { Columns, KeyColumn, TableStorage } from "./table.js";

import { bindSource, compositeKey, readRuntime } from "./drizzle-source.js";
import {
  deviceOnly,
  everyone,
  isPlaced,
  isThrough,
  personal,
  type Partition,
} from "./partition.js";

/** A table entry's partition as the manifest names it, whatever says which one a row is in. */
export const entryPartition = (written: Partition): Partition => {
  if (isThrough(written)) return written.pointed.partition;
  return isPlaced(written) ? written.placed.partition : written;
};

type DrizzleColumns = ReturnType<typeof readRuntime>["columns"];

/**
 * The key of the Drizzle column that holds the partition's id: the one `.column(…)` named, or
 * `<partition>Id`. `undefined` for `everyone` and `deviceOnly`, which have one instance and so
 * no id to hold, and for a table whose rows are placed by another's.
 */
function partitionKey(name: string, drizzle: DrizzleColumns, written: Partition) {
  const kind = entryPartition(written);
  if (kind === everyone || kind === deviceOnly || isThrough(written)) return undefined;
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

/** The column that holds the partition's id, checked: text, and not the key by itself. */
function partitionColumn(name: string, key: string, columns: Columns, several: boolean) {
  const def = columns[key]?.def;
  if (def?.primaryKey === true && !several)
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
  /** The keys of the columns that hold the partition's id and those of the ones around it; no rule and no write names one. */
  readonly partitionKeys: readonly string[];
}

/** Each column of a table's `primaryKey({ columns })`, as storage and the schema name it; absent for a key of one. */
function keyColumns(
  drizzle: DrizzleTableLike,
  columns: DrizzleColumns,
  own: readonly (readonly [key: string, kind: string])[],
): readonly KeyColumn[] | undefined {
  const several = compositeKey(drizzle);
  if (several.length < 2) return undefined;
  return several.map((name) => {
    const key = Object.entries(columns).find(([, info]) => info.name === name)?.[0] ?? name;
    const kind = own.find(([held]) => held === key)?.[1];
    return { name, holds: kind === undefined ? { column: key } : { partition: kind } };
  });
}

/** The keys of the columns that hold the ids of the partitions around a table's own, outermost first. */
function outerKeys(name: string, drizzle: DrizzleColumns, written: Partition): readonly string[] {
  return entryPartition(written).outer.map((outer) => {
    const key = `${outer}Id`;
    if (Object.hasOwn(drizzle, key)) return key;
    return panic(
      `${name}: a table in the partition "${entryPartition(written).name}" also keeps the id of the ${outer} it is within, in a column named ${key}, and this table has none`,
    );
  });
}

/**
 * Splits a declared table's columns into what syncs and where it is stored. The columns that
 * hold the partition's id, and the ids of the ones around it, are the app's and are filled by
 * syncmesh, so they are no columns of the schema; every other column is stored under its Drizzle
 * database name.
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
  const own = partitionKey(name, runtime.columns, written);
  const outer = own === undefined ? [] : outerKeys(name, runtime.columns, written);
  const keys = own === undefined ? [] : [...outer, own];
  const named = Object.entries(runtime.columns).filter(([at]) => !keys.includes(at));
  const kinds =
    own === undefined ? [] : [...entryPartition(written).outer, entryPartition(written).name];
  const several = keyColumns(
    drizzle,
    runtime.columns,
    keys.map((key, at) => [key, kinds[at] ?? ""] as const),
  );
  const renamed = named.filter(([at, info]) => info.name !== at);
  const storage = {
    partitionColumn: false,
    ...(renamed.length > 0 && {
      databaseNames: Object.fromEntries(renamed.map(([at, info]) => [at, info.name])),
    }),
    ...(several !== undefined && { keyColumns: several }),
  } satisfies TableStorage;
  if (own === undefined) return { columns, storage, partitionKeys: keys };
  for (const key of keys) partitionColumn(name, key, columns, several !== undefined);
  const synced = Object.fromEntries(Object.entries(columns).filter(([at]) => !keys.includes(at)));
  bindSource(synced, runtime.schema, runtime.name);
  const stored = (key: string): string => runtime.columns[key]?.name ?? key;
  const held = {
    kind: entryPartition(written).name,
    name: stored(own),
    ...(outer.length > 0 && {
      outer: outer.map((key, at) => ({
        kind: entryPartition(written).outer[at] ?? "",
        name: stored(key),
      })),
    }),
  };
  return { columns: synced, storage: { ...storage, partitionColumn: held }, partitionKeys: keys };
}
