import type { EngineOptions, StoredEvent, ValidationError } from "@syncmesh/engine";
import type { SyncEvent } from "@syncmesh/kernel";
import type { Table } from "@syncmesh/schema";

import { PartitionNotGranted } from "@syncmesh/engine";
import { partitionKind } from "@syncmesh/kernel";
import { Result, omitUndefined } from "@syncmesh/result";
import { decodeEventCore, signEvent } from "@syncmesh/wire";

import type { BootOptions } from "./boot.js";

/** What a boot opens its stores with: the tables, the guard, the log, and whether they are a server's one copy. */
export const storeSettings = (
  options: Pick<BootOptions, "strict" | "log" | "oneCopy">,
  tables: readonly Table[],
) => omitUndefined({ tables, strict: options.strict, log: options.log, oneCopy: options.oneCopy });

/**
 * Signs a server's own event as it is written, so its log holds it as it holds an event that
 * arrived: the core and the signature. An event in a sealed partition is sealed there too, with
 * the key the server's own access carries; with no key at hand the write is refused, since
 * nothing else would ever seal it and its rooms serve only what is signed.
 */
const signing =
  ({
    identity,
    sealedKinds,
    keys,
    lent,
  }: Pick<BootOptions, "identity" | "sealedKinds" | "keys" | "lent">) =>
  (event: SyncEvent): Result<StoredEvent, ValidationError> => {
    const { partition } = event;
    const sealed = partition !== undefined && sealedKinds?.has(partitionKind(partition)) === true;
    const ring = sealed
      ? [keys, lent].find((each) => each?.currentKey(partition) !== undefined)
      : undefined;
    if (sealed && ring === undefined)
      return Result.err(
        new PartitionNotGranted({
          table: event.changes[0]?.table ?? "",
          partition,
          message: `${partition} is sealed and this server holds no key for it: the key arrives inside its own access`,
        }),
      );
    const { core, sig } = signEvent(event, identity, ring?.crypto());
    // what it was only lent a key for it holds as it holds a member's write there: unread
    const held = ring !== undefined && ring === lent ? decodeEventCore(core).unwrap() : event;
    return Result.ok({ event: held, core, sig });
  };

/**
 * What an engine is opened with where its database is a server's only store (`Storage.oneCopy`):
 * rows read as a batch needs them, its own events signed as they are written, and a write it
 * does not take left to its rooms, which keep it in the database. No table of the app's is kept
 * whole: a table with a document column is read by key like every other, by the document runtime
 * as much as by the fold. Nothing for any other node.
 */
export const oneCopyEngine = (
  options: Pick<BootOptions, "oneCopy" | "identity" | "sealedKinds" | "keys" | "lent">,
): Pick<EngineOptions, "rows" | "sign" | "parks"> =>
  options.oneCopy === true ? { rows: "on-demand", sign: signing(options), parks: "caller" } : {};

/** Whose blanks an engine believes: the key holder its node's trust names, when it names one. */
export const keyHolding = (
  options: Pick<BootOptions, "authority" | "retired">,
): Pick<EngineOptions, "keyHolder" | "retiredHolders"> =>
  options.authority === undefined
    ? {}
    : {
        keyHolder: options.authority,
        ...(options.retired !== undefined && {
          retiredHolders: new Set(options.retired.map(({ peer }) => peer)),
        }),
      };

/**
 * The device that corrects what it refuses for good, as `createRefusalCorrections` is told it.
 * None where the database is a server's only store: there a refused write becomes a blank, and
 * the rows as they stand go out with it (plan/api-redesign.md, 15.0 part 3).
 */
export const correctingAuthority = (options: Pick<BootOptions, "authority" | "oneCopy">) =>
  options.oneCopy === true ? undefined : options.authority;
