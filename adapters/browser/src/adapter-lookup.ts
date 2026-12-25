import type { AnyAdapter } from "@syncmesh/docs";
import type { DocumentAddress } from "@syncmesh/procedures/device";
import type { Table } from "@syncmesh/schema";

/** The part of a schema a document's adapter is found from: its tables, as declared. */
export interface DeclaredTables {
  readonly entries: readonly { readonly table: Pick<Table, "name" | "columns"> }[];
}

/** The adapter each document column was declared with, among the ones a client was given. */
export const createAdapterLookup =
  (schema: DeclaredTables, adapters: readonly AnyAdapter[] | undefined) =>
  (address: DocumentAddress): AnyAdapter | undefined => {
    const entry = schema.entries.find((declared) => declared.table.name === address.table);
    const id = entry?.table.columns[address.column]?.def.doc?.adapter;
    return id === undefined ? undefined : adapters?.find((adapter) => adapter.id === id);
  };
