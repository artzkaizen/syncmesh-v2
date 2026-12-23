import type { ColumnName, TableName } from "@syncmesh/kernel";

import { panic } from "@syncmesh/result";

import type { AnyDeclaredTable } from "./declared.js";
import type { SchemaEntry } from "./manifest.js";
import type { WrittenTables } from "./written.js";

import { isDeclaredTable } from "./declared.js";
import { readRuntime, type DrizzleTableLike } from "./drizzle-source.js";

/** The row a table's rows belong with: `{ table: pages, column: blocks.pageId }`. */
export interface Follows {
  readonly table: DrizzleTableLike;
  /** The column of this table that holds the other row's key. */
  readonly column: object;
}

/** The same as data: which table is followed, and the column that says which of its rows. */
export interface FollowsRule {
  readonly table: TableName;
  readonly column: ColumnName;
}

/** Each entry with what its rows follow, once every table has its name. A definition mistake throws at module load. */
export function bindFollows(
  tables: WrittenTables = {},
  entries: readonly SchemaEntry[],
): readonly SchemaEntry[] {
  const written = new Map(
    Object.entries(tables).filter((pair): pair is [string, AnyDeclaredTable] =>
      isDeclaredTable(pair[1]),
    ),
  );
  if ([...written.values()].every(({ follows }) => follows === undefined)) return entries;
  const names = new Map([...written].map(([name, { table }]) => [table, name]));
  const bound = entries.map((entry) => {
    const name = String(entry.table.name);
    const declared = written.get(name);
    if (declared?.follows === undefined) return entry;
    const { table, column } = declared.follows;
    const parent = names.get(table);
    if (parent === undefined) panic(`${name}.follows: that table is not in this schema`);
    const at = Object.values(readRuntime(declared.table).columns).find((each) => each === column);
    const held = entry.table.columnNames;
    const key = Object.entries(readRuntime(declared.table).columns).find(
      ([, each]) => each === at,
    )?.[0];
    const own = key === undefined ? undefined : held[key];
    if (own === undefined)
      return panic(`${name}.follows: the column is not one of ${name}'s own synced columns`);
    const other = entries.find((each) => String(each.table.name) === parent);
    if (other?.table.keyColumns !== undefined)
      panic(`${name}.follows: the key of ${parent} is of several columns, which one cannot name`);
    if (other?.partition !== entry.partition)
      panic(`${name}.follows: ${parent} is in another kind of partition`);
    // SAFETY: a table's name as the manifest itself keyed it
    return { ...entry, follows: { table: parent as TableName, column: own } };
  });
  for (const entry of bound) {
    const seen = new Set<string>();
    for (let at = entry; at.follows !== undefined;) {
      if (seen.has(String(at.table.name))) panic(`${entry.table.name}.follows: it follows itself`);
      seen.add(String(at.table.name));
      const { table } = at.follows;
      const next = bound.find((each) => each.table.name === table);
      if (next === undefined) break;
      at = next;
    }
  }
  return bound;
}
