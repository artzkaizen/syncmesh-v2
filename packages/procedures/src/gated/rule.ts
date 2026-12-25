import type { PartitionKey, Row } from "@syncmesh/kernel";
import type { RoleSet } from "@syncmesh/policy";
import type { PolicyNode } from "@syncmesh/policy";
import type { SchemaEntry } from "@syncmesh/schema";
import type { Grant } from "@syncmesh/wire";

import { policyContext } from "@syncmesh/engine";
import { partitionKind } from "@syncmesh/kernel";
import { evaluate, resolveAllow, storedColumns } from "@syncmesh/policy";
import { bytesToHex, grantIn, sha256 } from "@syncmesh/wire";

/** One table whose rows the server hands out one by one, and the rule that says to whom. */
export interface GatedTable {
  readonly table: SchemaEntry["table"];
  readonly read: PolicyNode;
  /** The columns the rule reads, by the names a row's cells have. */
  readonly columns: ReadonlySet<string>;
}

export interface GatedSchema {
  readonly entries: readonly SchemaEntry[];
  readonly kindRoles: (kind: string) => RoleSet;
}

/** The tables of a declared partition the server decides the visibility of, by name. */
export const gatedTables = ({
  entries,
}: Pick<GatedSchema, "entries">): ReadonlyMap<string, GatedTable> =>
  new Map(
    entries.flatMap(({ table, visibility, allow }) => {
      if (visibility !== "authority" || allow === undefined) return [];
      const read = resolveAllow(allow, "read");
      return [
        [String(table.name), { table, read, columns: new Set(storedColumns(read, undefined)) }],
      ];
    }),
  );

/** Whether a table's rule lets whoever some access names have a row of a partition. */
export const mayHave = (
  { read }: GatedTable,
  held: Grant,
  { kindRoles }: Pick<GatedSchema, "kindRoles">,
  partition: PartitionKey,
  row: Row,
): boolean =>
  evaluate(
    read,
    policyContext(grantIn(held, partition), kindRoles(partitionKind(partition)), row, undefined),
  );

/** What names who somebody is and what the rules are: another name has a device sent its rows anew. */
export const standingName = (
  tables: ReadonlyMap<string, GatedTable>,
  held: Grant,
  partition: PartitionKey,
  turn: number,
): string => {
  const { account, role, claims } = grantIn(held, partition);
  const rules = [...tables].map(([name, { read }]) => [name, read]);
  const text = JSON.stringify([account, role ?? null, claims, rules, turn]);
  return bytesToHex(sha256(new TextEncoder().encode(text))).slice(0, 32);
};
