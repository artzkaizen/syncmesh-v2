import type { Result } from "@syncmesh/result";

import type { SqliteDriver } from "./driver.js";

/**
 * A driver that exists now for a database that opens later, so the client over it is made at
 * once. Every statement waits for the database; one that never opens fails each with why.
 */
export const laterDriver = (opening: Promise<Result<SqliteDriver, Error>>): SqliteDriver => {
  const opened = async (): Promise<SqliteDriver> => {
    const driver = await opening;
    if (driver.isErr()) throw driver.error;
    return driver.value;
  };
  return {
    run: async (sql, params) => (await opened()).run(sql, params),
    all: async (sql, params) => (await opened()).all(sql, params),
    transaction: async (fn) => {
      const driver = await opened();
      return driver.transaction === undefined ? fn() : driver.transaction(fn);
    },
    close: async () => {
      const driver = await opening;
      if (driver.isOk()) await driver.value.close?.();
    },
  };
};
