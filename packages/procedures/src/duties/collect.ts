import type { RowWrite, WriteKeys } from "@syncmesh/engine";
import type { PartitionKey, RowKey, TableName } from "@syncmesh/kernel";
import type { Act } from "@syncmesh/storage";

import { eachFollower, indexFollowers, loadRows, readStanding } from "@syncmesh/storage";

import type { DutyServer } from "./duty-server.js";

/** What an erasure or a restriction is asked about. */
export type What =
  /** Rows already known by their keys, by table. */
  | { readonly keys: Readonly<Record<string, readonly string[]>> }
  | { readonly user: string }
  | { readonly partition: PartitionKey }
  | {
      readonly rows: {
        readonly table: string;
        /** The rows, as a query over the table that answers their keys. */
        readonly sql: string;
        readonly params: readonly (string | number | boolean | null)[];
      };
    };

/** Keys by table, growing. */
type Keys = Map<string, Set<string>>;

const add = (keys: Keys, table: string, some: Iterable<string>): void => {
  const held = keys.get(table) ?? new Set();
  for (const key of some) held.add(key);
  keys.set(table, held);
};

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a table's name and a row's key are their own text */
export const writeKeys = (keys: Iterable<readonly [string, Iterable<string>]>): WriteKeys =>
  new Map([...keys].map(([table, set]) => [table as TableName, new Set([...set] as RowKey[])]));
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** The rows that belong with some rows, and with those, added to them. */
export async function withFollowers(
  { schema, driver }: Pick<DutyServer, "schema" | "driver">,
  keys: Keys,
): Promise<void> {
  const followers = indexFollowers(schema.entries);
  const queue = [...keys].map(([table, set]) => [table, [...set]] as const);
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const [table, some] = next;
    await eachFollower(driver, followers, table, some, async (found, marked) => {
      const { table: child, relation, key: pk, where } = found;
      const rows = await driver.all(`SELECT ${pk} FROM ${relation} WHERE ${where}`, [...marked]);
      const held = keys.get(child.name) ?? new Set();
      const fresh = rows.map(([key]) => String(key)).filter((key) => !held.has(key));
      if (fresh.length === 0) return;
      add(keys, child.name, fresh);
      queue.push([child.name, fresh]);
    });
  }
}

/** The rows named, as the server keeps them, by the partition each is in. */
const byPartition = (rows: readonly RowWrite[]): Act["rows"] => {
  const groups = new Map<PartitionKey | undefined, Record<string, string[]>>();
  for (const { table, key, record } of rows) {
    const group = groups.get(record.partition) ?? {};
    (group[table] ??= []).push(key);
    groups.set(record.partition, group);
  }
  return [...groups].map(([partition, keys]) => ({ partition, keys }));
};

/** Every row an act is about, those that belong with them included, and the columns it only empties. */
export async function collect(
  server: Pick<DutyServer, "schema" | "driver">,
  what: What,
): Promise<Pick<Act, "rows" | "clears">> {
  const { schema, driver } = server;
  const keys: Keys = new Map();
  const clears: Act["clears"][number][] = [];
  if ("keys" in what) for (const [table, some] of Object.entries(what.keys)) add(keys, table, some);
  else if ("rows" in what) {
    const { table, sql, params } = what.rows;
    const found = await driver.all(sql, [...params]);
    add(
      keys,
      table,
      found.map(([key]) => String(key)),
    );
  } else
    for (const entry of schema.entries) {
      const table = String(entry.table.name);
      const mine = entry.partition === "user";
      if ("user" in what && entry.userData === undefined && !mine) continue;
      const standing = (await readStanding(driver, entry, what)).unwrap();
      const clear = "user" in what && !mine ? entry.userData?.clear : undefined;
      if (clear === undefined)
        add(
          keys,
          table,
          standing.map(({ key }) => key),
        );
      else
        for (const { key, partition } of standing)
          clears.push({
            // SAFETY: the partition column's own value, which is a key the capture wrote
            partition: partition as PartitionKey | undefined,
            table,
            key,
            columns: Object.keys(clear),
          });
    }
  await withFollowers(server, keys);
  const held = (await loadRows(driver, writeKeys(keys))).unwrap();
  return { rows: byPartition(held), clears };
}
