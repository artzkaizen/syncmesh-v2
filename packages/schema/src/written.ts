import { parseSchemaVersion } from "@syncmesh/kernel";
import { panic } from "@syncmesh/result";

import type { AbilityFacts } from "./abilities.js";
import type { AnyDeclaredAction } from "./actions.js";
import type { ColumnsMap, Schema, SchemaEntry, TableEntry } from "./manifest.js";
import type { PresenceBlock, PresenceMap } from "./presence.js";
import type { GroupManifest, Groups } from "./relations.js";
import type { StandardSchemaV1 } from "./standard-schema.js";
import type { TableStorage } from "./table.js";

import { tableAbilities } from "./abilities.js";
import { isDeclaredTable, manifestEntry, type AnyDeclaredTable } from "./declared.js";
import { parseTableName } from "./names.js";

/** A manifest's tables in either form: columns written out, or `{ table, partition, allow }`. */
export type WrittenTables = Readonly<Record<string, TableEntry | AnyDeclaredTable>>;

/** A manifest as the implementation reads it, whichever overload typed it. */
export interface WrittenManifest<PC extends PresenceMap> {
  readonly tables?: WrittenTables;
  readonly schemas?: GroupManifest<Groups>;
  readonly presence?: PresenceBlock<PC>;
  readonly schemaVersion?: number;
  readonly version?: number;
  readonly dropped?: readonly string[];
  readonly user?: StandardSchemaV1 | undefined;
  readonly actions?: Readonly<Record<string, AnyDeclaredAction>> | undefined;
}

/** What a role may be given: the abilities of every ruled table, each under the name it has now. */
export function writtenAbilities(
  tables: WrittenTables = {},
  entries: readonly SchemaEntry[],
  actions: readonly string[],
): AbilityFacts {
  const written = new Map(
    Object.entries(tables).flatMap(([name, entry]) =>
      isDeclaredTable(entry) ? [[name, entry] as const] : [],
    ),
  );
  const ruled = entries
    .filter((entry) => entry.allow !== undefined)
    .map(({ table: { name } }) => name);
  const taken = ["actions", "all", "only"].find((name) => written.get(name)?.abilities);
  if (taken !== undefined) panic(`${taken}: a table with abilities cannot have this name`);
  const formerly = [...written].flatMap(([name, entry]) =>
    entry.formerly === undefined ? [] : [[entry.formerly, name] as const],
  );
  for (const [old, name] of formerly)
    if (Object.hasOwn(tables, old)) panic(`${name}.formerly: "${old}" is still a table`);
  return {
    tables: new Map(
      ruled.map((name) => [name, tableAbilities(name, written.get(name)?.abilities)]),
    ),
    actions,
    formerly: new Map(formerly),
  };
}

/**
 * Each entry as the manifest's own, and for one written as `{ table, partition, allow }`, where
 * its table's rows are stored.
 */
export function writtenEntries(tables: WrittenTables = {}) {
  const entries: Record<string, TableEntry> = {};
  const storage = new Map<string, TableStorage>();
  for (const [name, entry] of Object.entries(tables)) {
    if (!isDeclaredTable(entry)) {
      entries[name] = entry;
      continue;
    }
    const declared = manifestEntry(name, entry);
    entries[name] = declared.entry;
    storage.set(name, declared.storage);
  }
  return { entries, storage };
}

/**
 * The version a manifest declares and what it says about a user, each present only where it was
 * declared. A definition mistake throws at module load.
 */
export function declaredFacts(
  manifest: Pick<WrittenManifest<PresenceMap>, "version" | "schemaVersion" | "user">,
): Pick<Schema<ColumnsMap>, "schemaVersion" | "user"> {
  const facts = {};
  const version = manifest.version ?? manifest.schemaVersion;
  if (version !== undefined) {
    const parsed = parseSchemaVersion(version);
    if (parsed.isErr()) panic(`schemaVersion: ${version} is not a positive integer`);
    Object.assign(facts, { schemaVersion: parsed.value });
  }
  if (manifest.user !== undefined) Object.assign(facts, { user: manifest.user });
  return facts;
}

/**
 * The dropped names, checked the way the types cannot: each a table name, none declared again —
 * a write from an older build would otherwise fold into a different table under the old name.
 */
export function droppedTables(
  names: readonly string[],
  tables: Readonly<Record<string, TableEntry>>,
): ReadonlySet<string> {
  for (const name of names) {
    if (parseTableName(name).isErr()) panic(`dropped: "${name}" is not a table name`);
    if (Object.hasOwn(tables, name))
      panic(`dropped: "${name}" is declared too; a dropped table name is never reused`);
  }
  return new Set(names);
}
