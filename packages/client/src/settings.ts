import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { SqlDialect } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { GrantRegistry, GrantRegistryOptions } from "@syncmesh/wire";

import { omitUndefined, panic } from "@syncmesh/result";

import type { BootOptions } from "./boot.js";
import type { MeshOptions, Storage, Trust } from "./options.js";

import { createUnreadReport } from "./grants.js";

/**
 * `storage` as its two answers: the device's SQLite (a directory, a bare log, a store set and its
 * sweep), or a database somebody else also reads (row-level security). One is always absent.
 */
export const splitStorage = (storage: Storage | undefined) => ({
  local: storage?.dialect === "sqlite" ? storage : undefined,
  served: storage?.dialect === "postgres" ? storage : undefined,
});

/**
 * Panics on a `trust` whose private halves do not belong to it: an issuer key for some other
 * issuer, or an account key where links are not read. Both are configuration, wrong at open.
 */
export function checkTrust(trust: Trust): void {
  if (trust.issuerKey !== undefined && trust.issuerKey.peerId !== trust.issuer)
    panic(
      "trust.issuerKey does not match trust.issuer: the private half must belong to the configured root of trust",
    );
  // the same shape one table over: a key whose feature is off signs rows this peer will never
  // read, and a mesh half-configured that way looks like one where links simply do not work
  if (trust.accountKey !== undefined && trust.accounts !== true)
    panic(
      "trust.accountKey does not match trust.accounts: links are only read where `trust.accounts: true` is set",
    );
}

/** What this mesh believes access by, as its registry of it reads that. */
export const registrySettings = (
  { identity, log, trust = {} }: Pick<MeshOptions<ColumnsMap>, "identity" | "log" | "trust">,
  now: () => Temporal.Instant,
): GrantRegistryOptions => ({
  issuer: trust.issuer ?? identity.peerId,
  now,
  onUnread: createUnreadReport(log),
  earlier: trust.earlier,
  keys: trust.keys,
  onKeys: trust.onKeys,
});

/** The grouped options, read into what boot takes: the one place a group meets the engine's names. */
export function bootSettings<C extends ColumnsMap, D extends SqlDialect, PC extends PresenceMap>(
  options: MeshOptions<C, D, PC>,
  opened: {
    readonly now: () => Temporal.Instant;
    /** The grants this mesh holds: `get` for what a device may do now, `latest` for what it wrote. */
    readonly grants: Pick<GrantRegistry, "get" | "latest">;
    /** The sealed partitions' keys this mesh holds; absent where nothing is written sealed. */
    readonly keys?: BootOptions["keys"];
    /** Whoever this node's own writes are made for. */
    readonly person?: BootOptions["person"];
  },
): BootOptions {
  const { storage, trust = {} } = options;
  const { local, served } = splitStorage(storage);
  return {
    schema: options.schema,
    identity: options.identity,
    dataDir: local?.dir ?? ".syncmesh",
    now: opened.now,
    getGrant: opened.grants.get,
    latestGrant: opened.grants.latest,
    ...omitUndefined({
      issuer: trust.issuer,
      authority: trust.authority,
      retired: trust.retired,
      accounts: trust.accounts,
      driver: storage?.driver,
      stores: local?.stores,
      store: local?.store,
      stateStore: local?.stateStore,
      rls: served?.rls,
      strict: storage?.strict,
      oneCopy: storage?.oneCopy,
      sealedKinds: options.schema.sealedKinds,
      keys: opened.keys,
      lent: trust.lent,
      person: opened.person,
      undoDepth: options.undoDepth,
      lineageSettleAfter: options.lineageSettleAfter,
      docAdapters:
        options.documents === undefined
          ? undefined
          : new Set(options.documents.adapters.map((adapter) => adapter.id)),
      clockDrift: options.clockDrift,
      onError: options.onError,
      log: options.log,
      traceparent: options.traceparent,
    }),
  };
}
