import type { StoreFailure } from "@syncmesh/engine";
import type { Result } from "@syncmesh/result";
import type { OpenStoresOptions, SqliteDriver, StoreLocked, Stores } from "@syncmesh/storage";

import {
  acquireStoreLock,
  attachLog,
  lockPath,
  openStores,
  schemaName,
  statePath,
} from "@syncmesh/storage";
import { defaultDatabaseDirectory, openDatabaseSync } from "expo-sqlite";

import type { ExpoDatabase } from "./driver.js";

import { durableDriverOver } from "./driver.js";

export type { ExpoDatabase, SqlTrace } from "./driver.js";
export { expoSqliteDriverOver, traceStatements } from "./driver.js";

/**
 * Opens `name` with `expo-sqlite` as a driver for `@syncmesh/storage`. Sets WAL and
 * `synchronous = NORMAL` (RFC-0004), exactly as the Bun and Node adapters do.
 *
 * The database lives in the app's own documents directory, which is what makes a phone a peer
 * rather than a viewer: the log is on the device, the rows are folded from it locally, and a
 * `SELECT` answers with the aeroplane in flight (book ch. 3).
 *
 * @param name A database name — `expo-sqlite` resolves it under the app's sandbox — or
 *   `":memory:"` for one that lives as long as the driver. This is the **derived** half; the log
 *   is attached onto the driver afterwards with `attachLog` (RFC-0022).
 *
 * @example
 * const client = createClient({ schema, procedures, storage: sqlite({ driver: expoSqliteDriver("issues.db") }) });
 */
export function expoSqliteDriver(name: string): SqliteDriver {
  const db: ExpoDatabase = openDatabaseSync(name);
  return durableDriverOver(db);
}

/**
 * Where a name is on this phone. `openDatabaseSync` works this out for the file it opens; a file
 * SQLite attaches by itself needs the whole path.
 */
const placed = (file: string): string => {
  // SAFETY: declared `any` by expo-sqlite; both platforms answer the directory as a path
  const directory = defaultDatabaseDirectory as string;
  return `${directory.replace(/\/+$/, "")}/${file}`;
};

/**
 * One copy as a phone keeps it, over a driver: the event log at `<name>.db` with the folded state
 * beside it in a file named after `schema`, both held under one exclusive lock that `close` lets go.
 *
 * @param schema Which tables the state was folded for: a changed column refolds from the log
 *   instead of migrating.
 */
export async function expoStoreDriver(
  name: string,
  schema: string,
): Promise<Result<SqliteDriver, StoreLocked>> {
  const logPath = `${name}.db`;
  const lockDb: ExpoDatabase = openDatabaseSync(lockPath(logPath));
  // over the store, not the file: every file named after `logPath` is held and released together
  const lock = acquireStoreLock({
    path: logPath,
    run: (sql) => lockDb.execSync(sql),
    close: () => lockDb.closeSync(),
  });
  if (lock.isErr()) return lock;
  const driver = expoSqliteDriver(statePath(logPath, schema));
  await attachLog(driver, placed(logPath));
  return lock.map((held) => ({
    ...driver,
    close: async () => {
      await driver.close?.();
      held.release();
    },
  }));
}

export interface DefaultStoreOptions extends OpenStoresOptions {
  /** The store's name; `<name>.db` inside the app's own sandbox is the log. */
  readonly name: string;
}

/**
 * The durable default on a phone: {@link expoStoreDriver} with its stores open.
 *
 * The lock matters less here than on a desktop — an app is one process — and it is kept anyway,
 * because the failure it prevents is the same one everywhere: two engines over one log stamp
 * events below ones peers have already seen and lose them silently. A second open fails now with
 * `StoreLocked`, and `close` releases the hold.
 *
 * @example
 * const stores = (await defaultStore({ name: "issues" })).unwrap();
 */
export async function defaultStore(
  options: DefaultStoreOptions,
): Promise<Result<Stores, StoreFailure | StoreLocked>> {
  const driver = await expoStoreDriver(options.name, schemaName(options.tables ?? []));
  if (driver.isErr()) return driver;
  const stores = await openStores(driver.value, options);
  if (stores.isErr()) await driver.value.close?.();
  return stores;
}
