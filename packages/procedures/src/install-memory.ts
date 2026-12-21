import type { SqlDriver } from "@syncmesh/storage";

import { keepDeviceValue, readDeviceValue } from "@syncmesh/client";

/** What an install remembers across restarts, beside its key: a device, or a server. */
export interface DeviceMemory {
  readonly read: (key: string) => Promise<string | undefined>;
  readonly keep: (key: string, value: string) => Promise<void>;
}

/** What this install keeps beside its key, or a stand-in for one with no database. */
export const openMemory = (driver: SqlDriver | undefined): DeviceMemory => {
  const held = new Map<string, string>();
  if (driver === undefined)
    return {
      read: (key) => Promise.resolve(held.get(key)),
      keep: (key, value) => Promise.resolve(void held.set(key, value)),
    };
  return {
    read: async (key) => (await readDeviceValue(driver, key)).unwrapOr(undefined),
    keep: async (key, value) => void (await keepDeviceValue(driver, key, value)),
  };
};
