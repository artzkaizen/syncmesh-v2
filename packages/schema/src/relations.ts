import { panic } from "@syncmesh/result";

import type { ColumnsMap, Manifest, Schema, TableEntry, TablesOf } from "./manifest.js";
import type { PresenceMap } from "./presence.js";
import type { Table } from "./table.js";

import { sourceName, type ImportedRelation } from "./drizzle-source.js";
import { TABLE_IDENTIFIER } from "./names.js";

/** Replication always uses table.name. Only PostgreSQL and its change feed use the qualified relation. */
export function databaseName(
  table: Pick<Table, "name" | "relation">,
  dialect: "sqlite" | "postgres" = "postgres",
) {
  return dialect === "postgres" && table.relation ? table.relation : String(table.name);
}

/** Physical PostgreSQL source for SQL generators. Public is always explicit on a served read. */
export function postgresSource(table: Pick<Table, "name" | "relation">) {
  const name = databaseName(table);
  const dot = name.indexOf(".");
  return dot < 0
    ? { schema: "public", name }
    : { schema: name.slice(0, dot), name: name.slice(dot + 1) };
}

/** Each group is a table map keyed by the original unqualified relation name. */
export type Groups = Readonly<Record<string, ColumnsMap>>;
/** Native or Drizzle entries, with the column types of each table in scope for its rules. */
export type GroupManifest<S extends Groups> = {
  readonly [G in keyof S]: Manifest<S[G]>["tables"];
};
type FlatGroups<S extends Groups> = {
  [G in keyof S & string]: {
    [K in keyof S[G] & string as G extends "public" ? K : `${G}__${K}`]: S[G][K];
  };
}[keyof S & string];
type Intersect<U> = (U extends unknown ? (value: U) => void : never) extends (
  value: infer I,
) => void
  ? I
  : never;
type Imported<C extends ColumnsMap> = {
  [K in keyof C]: C[K] extends ImportedRelation<infer G, infer N>
    ? { readonly [P in G]: { readonly [Q in N]: TablesOf<C>[K] } }
    : never;
}[keyof C];
/** The ordinary manifest plus typed namespaces inferred from native groups and Drizzle sources. */
export type GroupedSchema<C extends ColumnsMap, S extends Groups, PC extends PresenceMap> = [
  keyof S | Imported<C>,
] extends [never]
  ? Schema<C, PC>
  : Schema<
      C & (Intersect<FlatGroups<S>> extends ColumnsMap ? Intersect<FlatGroups<S>> : {}),
      PC
    > & { readonly [G in keyof S]: TablesOf<S[G]> } & Intersect<Imported<C>>;

const reserved = new Set([
  "tables",
  "entries",
  "presence",
  "reserved",
  "merge",
  "docs",
  "kinds",
  "dropped",
  "user",
  "query",
  "mutation",
  "abilities",
  "actions",
  "abilityFacts",
  "parseAbilities",
  "parseRules",
  "then",
  "constructor",
  "prototype",
  "syncmesh",
  "syncmesh_served",
  "information_schema",
  "main",
  "temp",
]);
const validSchema = (name: string) =>
  TABLE_IDENTIFIER.test(name) &&
  !name.includes("__") &&
  !name.endsWith("_") &&
  !name.startsWith("pg_") &&
  !name.startsWith("sqlite_") &&
  !reserved.has(name);

const checkSchema = (name: string) => {
  if (!validSchema(name)) panic(`Invalid or reserved schema name "${name}"`);
};

// PostgreSQL's longest installed trigger prefix is "syncmesh_" (9 bytes).
const MAX_QUALIFIED_ID = 54;
const validTable = (name: string) =>
  TABLE_IDENTIFIER.test(name) && name.length <= 63 && !name.startsWith("sqlite_");
const joined = (schema: string, table: string) => schema + "__" + table;

/** A serialized relation may never substitute another table for an existing wire ID. */
export function matchesRelation(id: string, relation: string) {
  const [schema, table, ...rest] = relation.split(".");
  return (
    !!schema &&
    !!table &&
    !rest.length &&
    schema !== "public" &&
    validSchema(schema) &&
    validTable(table) &&
    id.length <= MAX_QUALIFIED_ID &&
    id === joined(schema, table)
  );
}

/** Reject ambiguous IDs rather than guessing whether an old flat name belongs to a schema. */
export function relationId(schema: string, name: string) {
  checkSchema(schema);
  if (!validTable(name)) panic(`Invalid table name "${schema}.${name}"`);
  if (schema === "public") return name;
  const id = joined(schema, name);
  if (id.length > MAX_QUALIFIED_ID)
    panic(
      `Qualified name "${schema}.${name}" exceeds the ${MAX_QUALIFIED_ID}-byte replication ID limit`,
    );
  return id;
}

function origin(key: string, entry: TableEntry, group?: string) {
  const source = sourceName(entry.columns);
  const dot = source?.indexOf(".") ?? -1;
  const inferred = dot < 0 ? undefined : source?.slice(0, dot);
  const bare = inferred && source ? source.slice(dot + 1) : key;
  const scope = group ?? inferred;
  if (
    source !== undefined &&
    (group !== undefined
      ? source !== (group === "public" ? key : group + "." + key)
      : !inferred && source !== key)
  )
    panic(
      `${group ? group + "." : ""}${key}: imported columns come from the Drizzle table "${source}"`,
    );
  return { scope, bare };
}
export function declarations(
  flat: Readonly<Record<string, TableEntry>>,
  groups: GroupManifest<Groups>,
) {
  const ids = new Map<string, TableEntry>();
  const bindings = new Map<
    string,
    { key: string; group?: string; bare: string; relation?: string }
  >();
  const add = (key: string, entry: TableEntry, group?: string) => {
    if (key === "__proto__" || !entry?.columns) panic(`Expected a synced table entry for "${key}"`);
    const { scope, bare } = origin(key, entry, group);
    const id = scope ? relationId(scope, bare) : key;
    const relation = scope && scope !== "public" ? scope + "." + bare : undefined;
    if (ids.has(id)) panic(`Duplicate table or replication ID collision: "${id}"`);
    ids.set(id, entry);
    bindings.set(id, {
      key: group ? id : key,
      bare,
      ...(scope && { group: scope }),
      ...(relation && { relation }),
    });
  };
  for (const [key, entry] of Object.entries(flat)) add(key, entry);
  for (const [group, entries] of Object.entries(groups)) {
    checkSchema(group);
    for (const [key, entry] of Object.entries(entries)) add(key, entry, group);
  }
  return { tables: Object.fromEntries(ids), bindings };
}
