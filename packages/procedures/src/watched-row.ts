import type { MeshSchema } from "@syncmesh/client";
import type { SQL, Table as DrizzleTable } from "drizzle-orm";

import { panic } from "@syncmesh/result";
import { keyParts, syncedTables } from "@syncmesh/schema";
import { and, eq, getColumns, getTableUniqueName } from "drizzle-orm";

/** The part of a Drizzle database that reads one row; a mesh's own handle has it on either dialect. */
export interface ReadsRows {
  select(): {
    from(table: DrizzleTable): {
      where(rule: SQL | undefined): PromiseLike<readonly object[]>;
    };
  };
}

/** The schema's own table for a Drizzle table the app watches. */
export const schemaTable = (schema: MeshSchema, table: DrizzleTable) => {
  // `public.notes`, or `billing.invoices` for a table of a Postgres schema of its own
  const unique = getTableUniqueName(table);
  return (
    syncedTables(schema).find((each) => (each.relation ?? `public.${each.name}`) === unique) ??
    panic(`server.watch: the table "${unique}" is not one of the schema's tables`)
  );
};

/** The row of a Drizzle table a synced key names, as a condition: each part, where the key is of several columns. */
export const keyIs = (
  table: DrizzleTable,
  synced: ReturnType<typeof schemaTable>,
  key: string,
): SQL | undefined => {
  const columns = Object.entries(getColumns(table));
  const equal = (column: (typeof columns)[number][1] | undefined, value: string) =>
    eq(column ?? panic(`"${synced.name}" has no key column`), value);
  if (synced.keyColumns === undefined)
    return equal(columns.find(([name]) => name === synced.primaryKey)?.[1], key);
  const parts = keyParts(key);
  return and(
    ...synced.keyColumns.map(({ name }, at) =>
      equal(columns.find(([, column]) => column.name === name)?.[1], parts[at] ?? ""),
    ),
  );
};
