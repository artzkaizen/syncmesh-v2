import type { EngineOptions, StoredEvent } from "@syncmesh/engine";
import type { DocColumns, SyncEvent, TableName } from "@syncmesh/kernel";
import type { Table } from "@syncmesh/schema";

import { partitionKind } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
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
 * rows read as a batch needs them, its own events signed as they are written, and a write it
 * does not take left to its rooms, which keep it in the database. Nothing for any other node.
 */
export const oneCopyEngine = (
  options: Pick<BootOptions, "oneCopy" | "identity" | "sealedKinds">,
  docs?: DocColumns,
): Pick<EngineOptions, "rows" | "sign" | "parks" | "resident"> =>
  options.oneCopy === true
    ? { rows: "on-demand", sign: signing(options), parks: "caller", resident: resident(docs) }
    : {};

/**
 * The tables a one-copy server keeps whole in memory: the reserved ones its ladder reads, and
 * every table with a document column. The document runtime reads a document's row by key from
 * code that cannot wait for a read, and walks such a table to derive its columns again.
 */
const resident = (docs: DocColumns | undefined): readonly TableName[] => [
  RESERVED.policy,
  RESERVED.revocations,
  RESERVED.links,
  ...(docs?.keys() ?? []),
];

/** Whose blanks an engine believes: the key holder its node's trust names, when it names one. */
export const keyHolding = (
  options: Pick<BootOptions, "authority">,
): Pick<EngineOptions, "keyHolder"> =>
  options.authority === undefined ? {} : { keyHolder: options.authority };

/**
 * The device that corrects what it refuses for good, as `createRefusalCorrections` is told it.
 * None where the database is a server's only store: there a refused write becomes a blank, and
 * the rows as they stand go out with it (plan/api-redesign.md, 15.0 part 3).
 */
export const correctingAuthority = (options: Pick<BootOptions, "authority" | "oneCopy">) =>
  options.oneCopy === true ? undefined : options.authority;
