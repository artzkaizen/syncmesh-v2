import type { ColumnDef, Table, Value } from "@syncmesh/schema";

import { fromWireValue, toWireValue } from "@syncmesh/schema";
import { customType, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

function scalar<T>(storage: string) {
  return customType<{ data: T }>({ dataType: () => storage })();
}
type Builder<T> = ReturnType<typeof scalar<T>>;
type ReplicaColumns<T extends Table> = {
  [K in keyof T["columns"] & string]: null extends Value<T["columns"][K]>
    ? Builder<NonNullable<Value<T["columns"][K]>>>
    : ReturnType<Builder<Value<T["columns"][K]>>["notNull"]>;
};

function builder({ kind }: ColumnDef) {
  switch (kind) {
    case "boolean":
      return integer({ mode: "boolean" });
    case "integer":
      return integer();
    case "float":
      return real();
    case "blob":
      return scalar<Uint8Array>("blob");
    case "json":
      return text({ mode: "json" });
    case "timestamp":
      return customType<{ data: ReturnType<typeof fromWireValue>; driverData: number }>({
        dataType: () => "integer",
        toDriver: (value) => Number(toWireValue(value)),
        fromDriver: (value) => fromWireValue(kind, value),
      })();
    default:
      return text();
  }
}

/** Build the device's Drizzle table from a manifest entry, including its storage codecs and key. */
export function sqliteReplica<T extends Table>(table: T) {
  const columns = Object.entries(table.columns).map(([name, { def }]) => {
    const column = builder(def);
    if (def.primaryKey) column.primaryKey();
    if (!def.nullable) column.notNull();
    return [name, column] as const;
  });
  // SAFETY: builder selects the SQLite codec for each declared kind and applies the same nullability.
  return sqliteTable(String(table.name), Object.fromEntries(columns) as ReplicaColumns<T>);
}
