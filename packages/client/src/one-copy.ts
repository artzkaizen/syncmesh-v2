import type { EngineOptions, StoredEvent } from "@syncmesh/engine";
import type { SyncEvent } from "@syncmesh/kernel";
import type { Table } from "@syncmesh/schema";

import { partitionKind } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";
import { signEvent } from "@syncmesh/wire";

import type { BootOptions } from "./boot.js";

/** What a boot opens its stores with: the tables, the guard, the log, and whether they are a server's one copy. */
export const storeSettings = (
  options: Pick<BootOptions, "strict" | "log" | "oneCopy">,
  tables: readonly Table[],
) => omitUndefined({ tables, strict: options.strict, log: options.log, oneCopy: options.oneCopy });

/**
 * Signs a server's own event as it is written, so its log holds it as it holds an event that
 * arrived: the core and the signature. An event in a sealed partition is left for the link that
 * seals it to sign.
 */
const signing =
  ({ identity, sealedKinds }: Pick<BootOptions, "identity" | "sealedKinds">) =>
  (event: SyncEvent): StoredEvent | undefined => {
    const sealed =
      event.partition !== undefined && sealedKinds?.has(partitionKind(event.partition));
    if (event.sealed === true || sealed === true) return undefined;
    const { core, sig } = signEvent(event, identity);
    return { event, core, sig };
  };

/**
 * What an engine is opened with where its database is a server's only store (`Storage.oneCopy`):
 * rows read as a batch needs them, and its own events signed as they are written. Nothing for
 * any other node.
 */
export const oneCopyEngine = (
  options: Pick<BootOptions, "oneCopy" | "identity" | "sealedKinds">,
): Pick<EngineOptions, "rows" | "sign"> =>
  options.oneCopy === true ? { rows: "on-demand", sign: signing(options) } : {};
