import type { StoreFailure } from "@syncmesh/engine";
import type { Table } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";
import { databaseName, parseTableName } from "@syncmesh/schema";

import type { GuardMode } from "./dialect.js";
import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { pgRelation } from "./identifiers.js";
import { attempt } from "./sql.js";

/**
 * Whether a write to a synced table made outside a captured transaction is refused (gaps U5).
 *
 * `true`, the default: a guard trigger raises on it, because the row would change and no event
 * would carry the change — the device diverges from every peer and nothing says so. `false` lets
 * such writes through, as before. `{ except }` guards every table but the ones named: a table an
 * external writer owns, whose changes reach the mesh some other way (CDC, RFC-0021).
 *
 * `{ stage }` names the tables something outside the mesh writes alongside it (RFC-0025's class
 * c): such a write is not refused but filed, its row's before and after, in the staged-changes
 * queue, and `stagedChangeSource` sweeps the queue into events the authority signs. A `TRUNCATE`
 * of a staged table is still refused on Postgres. A table named in both lists is staged.
 *
 * Only the fold's own writes pass the guard (`CaptureSql.fold`). A role that sets the capture
 * setting itself can get past it: this guards against mistakes, not against a hostile writer
 * holding the same connection.
 *
 * @example
 * ```ts
 * openStores(driver, { tables, strict: { stage: ["tasks"] } })
 * ```
 */
export type StrictCapture =
  | boolean
  | { readonly except?: readonly string[]; readonly stage?: readonly string[] };

/** What a {@link StrictCapture} setting does with each table's unarmed writes. */
export const strictMode =
  (strict: StrictCapture = true) =>
  (table: Table): GuardMode => {
    if (strict === true) return "refuse";
    if (strict === false) return "off";
    if (strict.stage?.includes(table.name) === true) return "stage";
    return strict.except?.includes(table.name) === true ? "off" : "refuse";
  };

/** Exactly what the strict guard's install runs for these tables, in order. */
export const guardStatements = (
  driver: Pick<SqlDriver, "dialect">,
  tables: readonly Table[],
  strict?: StrictCapture,
): readonly string[] => driverDialect(driver).capture.guardDdl(tables, strictMode(strict));

/**
 * Runs the guard's install for these tables, then drops it from every table that carries one and
 * is not among them: a table the schema no longer has, which no setting could otherwise reach.
 * Throws what the driver throws.
 */
export async function applyGuard(
  driver: SqlDriver,
  tables: readonly Table[],
  strict?: StrictCapture,
): Promise<void> {
  const { capture } = driverDialect(driver);
  for (const sql of guardStatements(driver, tables, strict)) await driver.run(sql);
  const named = new Set(tables.map((table) => databaseName(table, driver.dialect ?? "sqlite")));
  for (const [cell, schema] of await driver.all(capture.guardedTables)) {
    const bare = String(cell);
    const group = schema && schema !== "public" ? String(schema) : undefined;
    if (named.has(group ? group + "." + bare : bare)) continue;
    const name = parseTableName(group ? group + "__" + bare : bare);
    if (name.isErr() || parseTableName(bare).isErr()) continue;
    const on = schema
      ? pgRelation({ name: name.value, relation: String(schema) + "." + bare })
      : undefined;
    for (const sql of capture.unguardDdl(name.value, on)) await driver.run(sql);
  }
}

/**
 * Installs, stages or drops the strict-capture guard on these tables ({@link StrictCapture}), and
 * drops it from any table outside them that still carries one.
 */
export function installGuard(
  driver: SqlDriver,
  tables: readonly Table[],
  strict?: StrictCapture,
): Promise<Result<void, StoreFailure>> {
  return attempt("could not install the strict-capture guard", () =>
    applyGuard(driver, tables, strict),
  );
}

/**
 * Runs `fn` — the fold's own writes into the app's tables — past the strict guard, inside the
 * caller's transaction. The guard is back at rest after it, thrown or not, and a throw keeps its
 * own error.
 */
export async function folding<T>(driver: SqlDriver, fn: () => Promise<T>): Promise<T> {
  const { capture } = driverDialect(driver);
  await driver.run(capture.fold);
  const ran = await Result.tryPromise({ try: fn, catch: (cause) => cause });
  if (ran.isErr()) {
    // best effort: an aborted Postgres transaction refuses it, and its rollback resets the setting
    (await Result.tryPromise(() => driver.run(capture.unfold))).unwrapOr(undefined);
    throw ran.error;
  }
  await driver.run(capture.unfold);
  return ran.value;
}
