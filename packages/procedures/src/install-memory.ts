import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";

import { keepDeviceValue, readDeviceValue } from "@syncmesh/client";
import { Result } from "@syncmesh/result";

/**
 * What a device remembers across restarts, beside its key. A read that failed is an error and
 * never "nothing was kept", and so is a write that was not made: what is kept here says which
 * key the server signs with and whether anybody is signed in, and neither may be guessed.
 */
export interface DeviceMemory {
  readonly read: (key: string) => Promise<ResultType<string | undefined, Error>>;
  readonly keep: (key: string, value: string) => Promise<ResultType<void, Error>>;
}

/** What this install keeps beside its key, or a stand-in for one with no database. */
export const openMemory = (driver: SqlDriver | undefined): DeviceMemory => {
  const held = new Map<string, string>();
  if (driver === undefined)
    return {
      read: (key) => Promise.resolve(Result.ok(held.get(key))),
      keep: (key, value) => Promise.resolve(Result.ok(void held.set(key, value))),
    };
  return {
    read: (key) => readDeviceValue(driver, key),
    keep: (key, value) => keepDeviceValue(driver, key, value),
  };
};
