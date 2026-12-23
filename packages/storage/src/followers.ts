import type { SchemaEntry, Table } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { columnSql, pgRelation, quote } from "./identifiers.js";

/** The tables whose rows belong with rows of another, by the table they follow. */
export type Followers = ReadonlyMap<
  string,
  readonly { readonly table: Table; readonly column: string }[]
>;

export const indexFollowers = (
  entries: readonly {
    readonly table: Table;
    readonly follows?: SchemaEntry["follows"] | undefined;
  }[],
): Followers => {
  const followers = new Map<string, { readonly table: Table; readonly column: string }[]>();
  for (const { table, follows } of entries) {
    if (follows === undefined) continue;
    const held = followers.get(follows.table) ?? [];
    held.push({ table, column: columnSql(table, follows.column) });
    followers.set(follows.table, held);
  }
  return followers;
};

/** The rows of one table that follow some others, as a statement names them. */
export interface FollowerRows {
  readonly table: Table;
  readonly relation: string;
  /** Its key column. */
  readonly key: string;
  /** Which rows, with a placeholder for each key followed. */
  readonly where: string;
}

const MOST = 500;

/** Calls `each` with every follower of some rows, a table and a batch of keys at a time. */
export async function eachFollower(
  driver: SqlDriver,
  followers: Followers,
  table: string,
  keys: readonly string[],
  each: (found: FollowerRows, keys: readonly string[]) => Promise<void>,
): Promise<void> {
  const { placeholder } = driverDialect(driver);
  for (const { table: follower, column } of followers.get(table) ?? []) {
    const relation = driver.dialect === "postgres" ? pgRelation(follower) : quote(follower.name);
    for (let at = 0; at < keys.length; at += MOST) {
      const some = keys.slice(at, at + MOST);
      const marks = some.map((_, i) => placeholder(i + 1)).join(", ");
      const pk = follower.columnNames[follower.primaryKey];
      const key = pk === undefined ? '"id"' : columnSql(follower, pk);
      await each({ table: follower, relation, key, where: `${column} IN (${marks})` }, some);
    }
  }
}

/**
 * Deletes what belongs with each row a transaction deleted, and what belongs with that, in the
 * same transaction: with capture armed, so they are part of the one change.
 */
export async function deleteFollowers(driver: SqlDriver, followers: Followers): Promise<void> {
  if (followers.size === 0) return;
  const { capture } = driverDialect(driver);
  const done = new Set<string>();
  for (;;) {
    const gone = new Map<string, string[]>();
    // the last image logged of a row: one deleted and inserted again is still there
    const last = new Map<string, readonly [string, string, boolean]>();
    for (const [table, key, , , after] of await driver.all(capture.selectLog))
      last.set(`${String(table)} ${String(key)}`, [
        String(table),
        String(key),
        after === null || after === undefined,
      ]);
    for (const [at, [table, key, deleted]] of last) {
      if (!deleted || done.has(at) || !followers.has(table)) continue;
      done.add(at);
      gone.set(table, [...(gone.get(table) ?? []), key]);
    }
    if (gone.size === 0) return;
    for (const [table, keys] of gone)
      await eachFollower(driver, followers, table, keys, ({ relation, where }, some) =>
        driver.run(`DELETE FROM ${relation} WHERE ${where}`, [...some]),
      );
  }
}
