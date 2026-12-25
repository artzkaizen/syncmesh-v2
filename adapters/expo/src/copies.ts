import type { Router } from "@syncmesh/procedures";
import type { ClientOptions } from "@syncmesh/procedures/device";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { sqlite } from "@syncmesh/procedures";
import { syncedTables } from "@syncmesh/schema";
import { expoStoreDriver } from "@syncmesh/sqlite-expo";
import { laterDriver, schemaName } from "@syncmesh/storage";
import { Storage } from "expo-sqlite/kv-store";

import { digest } from "./digest.js";

/**
 * The file one copy lives in. A person's id is digested: a phone's file system may read two ids
 * that differ only in case as one name.
 */
export const copyName = (name: string | undefined, user?: string): string => {
  const base = name === undefined ? "syncmesh" : `syncmesh-${encodeURIComponent(name)}`;
  return user === undefined ? base : `${base}-${digest(user, 32)}`;
};

/** One person's copy in the app's own files. It opens as the client over it is made. */
export const phoneStorage = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  schema: ClientOptions<R, C, PC>["schema"],
  name: string | undefined,
  user: string | undefined,
) =>
  sqlite({
    driver: laterDriver(expoStoreDriver(copyName(name, user), schemaName(syncedTables(schema)))),
  });

/** Who last acted on this phone, per copy: whose copy a restart opens before any server answers. */
export const lastUser = (name: string | undefined) => {
  const key = `${copyName(name)}:user`;
  return {
    read: () => Storage.getItemSync(key) ?? undefined,
    write: (user: string | undefined): void => {
      if (user === undefined) Storage.removeItemSync(key);
      else Storage.setItemSync(key, user);
    },
  };
};
