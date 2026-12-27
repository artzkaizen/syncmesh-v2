import { panic } from "@syncmesh/result";

import type { AnyDeclaredTable } from "./declared.js";
import type { SchemaEntry } from "./manifest.js";
import type { PartitionThrough } from "./table.js";
import type { WrittenTables } from "./written.js";

import { isDeclaredTable } from "./declared.js";
import { readRuntime } from "./drizzle-source.js";
import { isThrough } from "./partition.js";

/**
 * Says of each table declared with `organization.through(invoices, lines.invoiceId)` which table
 * places its rows, once every table has its name. A definition mistake throws at module load.
 */
export function bindThrough(tables: WrittenTables = {}, entries: readonly SchemaEntry[]): void {
  const written = Object.entries(tables).filter((pair): pair is [string, AnyDeclaredTable] =>
    isDeclaredTable(pair[1]),
  );
  const bound = new Map<string, string>();
  for (const [name, declared] of written) {
    if (!isThrough(declared.partition)) continue;
    const { partition, table: other } = declared.partition.pointed;
    const said = `${name}: ${partition.name}.through(…)`;
    // a device could delete the row that places these, and leave them nowhere
    if (declared.writes !== "server")
      panic(`${said} is for a table only the server writes: say writes: "server"`);
    const parent = written.find(([, each]) => each.table === other);
    if (parent === undefined) return panic(`${said}: that table is not in this schema`);
    if (parent[1].writes !== "server")
      panic(`${said}: devices write ${parent[0]}, so one could delete the row that places these`);
    const own = entries.find((each) => String(each.table.name) === name);
    const through = entries.find((each) => String(each.table.name) === parent[0]);
    if (own === undefined || through === undefined) return panic(`${said}: a table has no entry`);
    const place = placedThrough(said, declared, own, through);
    Object.assign(own.table, { partitionColumn: { ...place, kind: partition.name } });
    bound.set(name, parent[0]);
  }
  refuseCircles(bound);
}

/** The column of one table that points at the rows of another, checked against both. */
function placedThrough(
  said: string,
  declared: AnyDeclaredTable,
  own: SchemaEntry,
  { table: through, partition }: SchemaEntry,
): Omit<PartitionThrough, "kind"> {
  if (partition !== own.partition)
    panic(`${said}: the rows of ${through.name} are in another kind of partition`);
  if (through.keyColumns !== undefined)
    panic(
      `${said}: the key of ${through.name} is of several columns, which one column cannot name`,
    );
  const written = isThrough(declared.partition) ? declared.partition.pointed.column : undefined;
  const key = Object.entries(readRuntime(declared.table).columns).find(
    // SAFETY: a Drizzle column is the same object in its table's runtime map; identity is the test
    ([, info]) => info === (written as object),
  )?.[0];
  const column = key === undefined ? undefined : own.table.columnNames[key];
  return column === undefined
    ? panic(`${said} names a column of another table`)
    : { through, column, name: own.table.databaseNames?.[column] ?? column };
}

/** Refuses tables that place each other's rows and nobody else's. */
function refuseCircles(bound: ReadonlyMap<string, string>): void {
  for (const start of bound.keys()) {
    const seen = new Set<string>();
    for (let at: string | undefined = start; at !== undefined; at = bound.get(at)) {
      if (seen.has(at)) panic(`${start}: its rows are placed by themselves`);
      seen.add(at);
    }
  }
}
