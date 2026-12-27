import type { SchemaEntry } from "@syncmesh/schema";
import type { NamedFile, SqlDriver } from "@syncmesh/storage";

import { readNamedFiles } from "@syncmesh/storage";

const place = ({ table, key, column }: Pick<NamedFile, "table" | "key" | "column">): string =>
  JSON.stringify([table, key, column]);

/** Which live rows name which files, followed as rows change. */
export function followNaming(driver: SqlDriver, entries: readonly SchemaEntry[]) {
  /** By place, newest last: a place that changes hands goes to the end. */
  const places = new Map<string, NamedFile>();
  const byHash = new Map<string, Set<string>>();
  const drop = (at: string): void => {
    const before = places.get(at);
    if (before === undefined) return;
    places.delete(at);
    const held = byHash.get(before.ref.hash);
    held?.delete(at);
    if (held?.size === 0) byHash.delete(before.ref.hash);
  };
  const add = (found: NamedFile): void => {
    const at = place(found);
    drop(at);
    places.set(at, found);
    const held = byHash.get(found.ref.hash) ?? new Set();
    held.add(at);
    byHash.set(found.ref.hash, held);
  };
  const tables = new Map(
    entries.flatMap(({ table, files }) =>
      files === undefined ? [] : [[String(table.name), [...files.keys()]] as const],
    ),
  );
  return {
    /** Whether any table of this schema holds files. */
    any: tables.size > 0,
    /** Reads every row again, or the ones whose keys changed; answers what they name now. */
    read: async (
      changed?: ReadonlyMap<string, ReadonlySet<string>>,
    ): Promise<readonly NamedFile[]> => {
      const keys = changed && new Map([...changed].filter(([table]) => tables.has(table)));
      if (keys?.size === 0) return [];
      const found = await readNamedFiles(driver, entries, keys === undefined ? {} : { keys });
      if (keys === undefined) for (const at of [...places.keys()]) drop(at);
      for (const [table, rows] of keys ?? [])
        for (const key of rows)
          for (const column of tables.get(table) ?? []) drop(place({ table, key, column }));
      for (const each of found) add(each);
      return found;
    },
    /** The rows that name one file. */
    of: (hash: string): readonly NamedFile[] =>
      [...(byHash.get(hash) ?? [])].flatMap((at) => places.get(at) ?? []),
    /** Every file some live row names, the one named last first. */
    newest: (): readonly NamedFile[] => [...places.values()].reverse(),
  };
}

export type Naming = ReturnType<typeof followNaming>;
