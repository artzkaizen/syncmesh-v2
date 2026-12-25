import type { Principal } from "@syncmesh/engine";
import type { RoleSet } from "@syncmesh/policy";
import type { SchemaEntry } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";

import { resolveAllow } from "@syncmesh/policy";
import { readNamedFiles, rowAllows } from "@syncmesh/storage";

/** Whether the server decides which device is sent which row of a table. */
const isGated = ({ visibility }: SchemaEntry): boolean => visibility === "authority";

/** Whether somebody who may see a partition may have one file kept for it. */
export type MayHaveFile = (user: Principal, partition: string, hash: string) => Promise<boolean>;

/**
 * Holds a file to the rows that name it: one that only rows the server keeps from somebody name
 * is kept from them too. A file no row names yet is on its way to one, and says nothing by its
 * hash to whoever does not have it.
 */
export function fileGate(
  driver: SqlDriver,
  entries: readonly SchemaEntry[],
  kindRoles: (kind: string) => RoleSet,
): MayHaveFile {
  if (!entries.some(isGated)) return () => Promise.resolve(true);
  return async (user, partition, hash) => {
    const naming = await readNamedFiles(driver, entries, { hash });
    const here = naming.filter((each) => each.partition === partition);
    for (const { table, key } of here) {
      const entry = entries.find((each) => String(each.table.name) === table);
      if (entry?.allow === undefined || !isGated(entry)) return true;
      const rule = resolveAllow(entry.allow, "read");
      const roles = kindRoles(entry.partition);
      if (await rowAllows(driver, { table: entry.table, key }, { rule, roles, user })) return true;
    }
    return here.length === 0;
  };
}
