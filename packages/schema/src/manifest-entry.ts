import type { ColumnName, StrategyName } from "@syncmesh/kernel";
import type { AllowBlock, PolicyNode } from "@syncmesh/policy";

import { panic } from "@syncmesh/result";

import type { FieldsFn } from "./bind.js";
import type { TableFiles } from "./files.js";
import type { TableEntry, SchemaEntry } from "./manifest.js";
import type { Columns, Table } from "./table.js";

import { combinators } from "./bind.js";
import { columnFromDef, columnStrategy } from "./column.js";
import { checkDerivedRules, type DeriveBlock } from "./documents.js";
import { RESERVED, everyone, isPartition, type Partition } from "./partition.js";

/** One table's entry as the schema hands it out: its rules as data, and each optional part it declares. */
export function schemaEntry(
  name: string,
  tbl: Table,
  partition: string,
  entry: TableEntry,
): SchemaEntry {
  const base: SchemaEntry = { table: tbl, partition, visibility: entry.visibility ?? "partition" };
  const allow = allowBlock(name, tbl, entry);
  const checked = {
    ...base,
    ...(entry.check !== undefined && { check: entry.check }),
    ...(entry.sqlWrites !== undefined && { sqlWrites: entry.sqlWrites }),
    ...(entry.userData !== undefined && { userData: entry.userData }),
    ...(entry.files !== undefined && { files: storedNames(tbl, entry.files) }),
  };
  const ruled = allow === undefined ? checked : { ...checked, allow };
  const fields = entry.allow === undefined ? undefined : fieldRules(name, tbl, entry.fields);
  const fielded = fields === undefined ? ruled : { ...ruled, fields };
  const derived = entry.derive === undefined ? fielded : { ...fielded, derive: entry.derive };
  const served = entry.sync === undefined ? derived : { ...derived, sync: entry.sync };
  return entry.retired === true ? { ...served, retired: true } : served;
}

/** The columns that hold files, under the names their cells are kept by. */
const storedNames = (tbl: Table, files: TableFiles): TableFiles =>
  new Map([...files].map(([column, rules]) => [tbl.columnNames[column] ?? column, rules]));

/**
 * A table's `allow` rules as data, refusing a write rule that reads a derived column.
 *
 * @throws {InvalidDerive}
 */
function allowBlock(name: string, tbl: Table, entry: TableEntry): AllowBlock | undefined {
  const allow = entry.allow?.(combinators());
  if (allow !== undefined && entry.derive !== undefined)
    checkDerivedRules(name, tbl, entry.derive, allow);
  return allow;
}

/**
 * A table's field rules as data, checked the way the types cannot for a value: every rule names a
 * column the table has, and none names the primary key — a row whose identity reads as `null` is
 * not a row anything can address, update or delete.
 */
function fieldRules(
  name: string,
  tbl: Table,
  fields: FieldsFn<Columns, string> | undefined,
): Readonly<Record<string, PolicyNode>> | undefined {
  if (fields === undefined) return undefined;
  const rules = Object.entries(fields(combinators())).filter(
    (pair): pair is [string, PolicyNode] => pair[1] !== undefined,
  );
  if (rules.length === 0) return undefined;
  for (const [column] of rules) {
    if (!Object.hasOwn(tbl.columns, column))
      panic(`${name}.fields: there is no column "${column}"`);
    if (tbl.primaryKey === column)
      panic(`${name}.fields: "${column}" is the primary key, which every reader must see`);
  }
  return Object.fromEntries(rules);
}

/** The kind a table's rows live in, with the two `allow` guards the types cannot express for a value. */
export function declarePartition(
  name: string,
  entry: TableEntry,
  declare: (value: Partition) => string,
): string {
  if (entry.visibility === "authority" && entry.partition === undefined) return "global";
  const value = entry.partition ?? everyone;
  // a manifest built where the types did not reach — generated, or spread from `any`
  if (!isPartition(value)) panic(`${name}: unknown partition kind "${String(value)}"`);
  // a reserved kind's rule *is* what it is (server-written, one account, one device), so an
  // `allow` block on one would be a second rule with nothing to say
  if (RESERVED.has(value.name) && entry.allow !== undefined)
    panic(`${name}: a table in the reserved kind "${value.name}" takes no allow rule`);
  if (!RESERVED.has(value.name) && entry.allow === undefined)
    panic(`${name}: a table in a declared partition kind needs an allow rule`);
  return declare(value);
}

/** The strategies the fold needs: `lww` is the default and is left out, so an empty map means no rules. */
export function mergeRules(name: string, tbl: Table): Map<ColumnName, StrategyName> {
  const rules = new Map<ColumnName, StrategyName>();
  for (const [key, column] of Object.entries(tbl.columns)) {
    const strategy = columnStrategy(column.def);
    if (strategy !== undefined && strategy !== "lww")
      rules.set(tbl.columnNames[key] ?? panic(`${name}.${key}: unnamed column`), strategy);
  }
  return rules;
}

/**
 * The columns with every derive target marked by the document column it reads, so the projection,
 * capture and the validator tell a derived column apart from the table alone. Runs after
 * {@link docColumnEntries} has refused what a materialiser could not honour.
 */
export function derivedColumns(columns: Columns, derive: DeriveBlock<Columns>): Columns {
  return Object.fromEntries(
    Object.entries(columns).map(([key, column]) => {
      const derivation = derive[key];
      return [
        key,
        derivation === undefined
          ? column
          : columnFromDef({ ...column.def, derived: { from: derivation.from } }),
      ];
    }),
  );
}
