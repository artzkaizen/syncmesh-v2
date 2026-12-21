import type { Coverage, Engine, FoldBatch, Narrowed, PurgeScope, Purged } from "@syncmesh/engine";
import type { PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { BlobHash, BlobStore } from "@syncmesh/storage";
import type { GrantRegistry } from "@syncmesh/wire";

import { entitledInterest, revocationKey, revokedAt, scopeFrom, scopeText } from "@syncmesh/engine";
import { getRecord } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
import { blobNamesIn, memoryBlobStore } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

export interface NarrowingDeps {
  readonly engine: Engine;
  readonly self: PeerId;
  readonly grants: GrantRegistry;
  /** This device's blob cache; what a purged row named is dropped from it unless this device made it. */
  readonly blobs: BlobStore;
  /** The app's hook, run before anything is removed (D45). */
  readonly onNarrowed?: (narrowed: Narrowed) => Promise<void> | void;
}

/** Every blob a set of rows names, before or after a purge. */
const named = (rows: Purged["before"]): ReadonlySet<BlobHash> => {
  const names = new Set<BlobHash>();
  for (const { record } of rows)
    for (const hash of blobNamesIn([...record.cells.values()].map((cell) => cell.value)))
      names.add(hash);
  return names;
};

/**
 * The bytes a purge left nothing to name: cached copies of blobs the dropped rows referenced, and
 * that no row still held does — the rebuilt ones, or any other this device may still read. A blob
 * this device made is kept — it may be the only copy anywhere, and its author may always read
 * what it wrote.
 */
async function dropBlobs(deps: NarrowingDeps, purged: Purged): Promise<void> {
  const gone = named(purged.before);
  if (gone.size === 0) return;
  const kept = named(
    [...deps.engine.state()].flatMap(([table, records]) =>
      [...records].map(([key, record]) => ({ table, key, record })),
    ),
  );
  for (const hash of gone) {
    if (kept.has(hash)) continue;
    if ((await deps.blobs.origin(hash)) === "cached") await deps.blobs.delete(hash);
  }
}

/**
 * The scope a purge leaves this device's cursors claiming: the interest they were true for, cut to
 * the partitions it may still read. Recorded so a later widening re-pages what the purge took —
 * on a relay and on a peer link alike (D23) — instead of standing on cursors that say it is held.
 */
function rescope(engine: Engine, partitions: readonly PartitionKey[]): void {
  const coverage = engine.coverage();
  const { interest, entitlement } = scopeFrom(coverage.scope);
  const scope = scopeText(entitledInterest(interest, partitions), entitlement);
  engine.adoptCoverage({ synced: coverage.synced, local: coverage.local, scope });
}

/**
 * A purge of every held row and event of these partitions, bar the authority's own word to this
 * device: that it ended this device's access there, which is what the device refuses its next
 * write by, and each correction of a write this device made, without which that write would come
 * back when its rows are rebuilt.
 */
const partitionsOut = (lost: ReadonlySet<PartitionKey>, self: PeerId): PurgeScope => {
  const out = (partition: PartitionKey | undefined): boolean =>
    partition !== undefined && lost.has(partition);
  const toThisDevice = (event: SyncEvent): boolean => {
    const { partition } = event;
    if (partition === undefined) return false;
    const withdrawal = revocationKey(partition, self);
    return event.changes.some((change) => {
      if (!("key" in change)) return false;
      if (change.table === RESERVED.revocations) return change.key === withdrawal;
      // a correction is filed under the event it answers, which begins with that event's author
      return change.table === RESERVED.corrections && change.key.startsWith(`${self}-`);
    });
  };
  return {
    events: (event) => out(event.partition) && !toThisDevice(event),
    rows: (record) => out(record.partition),
  };
};

/** Whether a coverage claims any of the lost partitions: unscoped, or a scope naming one. */
const widerThan = (coverage: Coverage, lost: ReadonlySet<PartitionKey>): boolean => {
  const partitions = scopeFrom(coverage.scope).interest?.partitions;
  return partitions === undefined || partitions.some((partition) => lost.has(partition));
};

/** Folds that bring rows from elsewhere: a late one of a lost partition is purged on arrival. */
const ARRIVALS = new Set<FoldBatch["source"]>(["remote", "snapshot", "repair"]);

/** Whether a fold wrote any row of these partitions. */
const wroteInto = (engine: Engine, batch: FoldBatch, lost: ReadonlySet<PartitionKey>): boolean => {
  const state = engine.state();
  for (const [table, keys] of batch.writeKeys)
    for (const key of keys) {
      const partition = getRecord(state, table, key)?.partition;
      if (partition !== undefined && lost.has(partition)) return true;
    }
  return false;
};

/**
 * What a narrowed entitlement does on this device (D45): the app hears it first, then the device
 * purges what it may no longer read and the cached blobs only those rows named.
 *
 * Two things find a narrowing. This device's own grant naming fewer partitions than the one it
 * held is the first, found here. A relay re-paging this device under a narrower entitlement from
 * the authority is the second, found by that transport and handed to {@link purge}. Both run in
 * one queue, so two narrowings in quick succession purge in the order they were found.
 *
 * A device learns of a narrowing only when the grant reaches it; one that narrows while offline
 * purges on the next session that carries the grant. A failure is a warning, not a stop: the
 * device keeps working, and the next narrowing it learns of tries again.
 */
export function watchNarrowing(deps: NarrowingDeps) {
  const { engine, self, grants } = deps;
  let held = grants.all().find((grant) => grant.device === self)?.partitions;
  let queue: Promise<void> = Promise.resolve();
  /**
   * Partitions purged and not granted since. An event of one can still arrive after the purge — it
   * was in flight when the grant narrowed, before the far side heard of it — and is purged on
   * arrival, without telling the app again. Held for the process: a session opened after a restart
   * is already served under the narrower grant. While one is lost, every snapshot that lands
   * has its scope cut back to the grant again.
   */
  const lost = new Set<PartitionKey>();

  const purgeQuietly = async (scope: PurgeScope): Promise<void> => {
    const purged = await engine.purge(scope);
    if (purged.isErr()) {
      engine.log.warn("mesh.narrowing.failed", "a narrowed entitlement could not be purged", {
        cause: purged.error,
      });
      return;
    }
    await dropBlobs(deps, purged.value);
  };

  const run = async (narrowed: Narrowed, scope: PurgeScope): Promise<void> => {
    // nothing named: a late arrival of what the app was already told of, purged without a word
    if (narrowed.partitions.length === 0 && narrowed.tables.length === 0)
      return purgeQuietly(scope);
    const told = await Result.tryPromise({
      try: async () => deps.onNarrowed?.(narrowed),
      catch: (cause) => cause,
    });
    // the hook is the app's; one that throws has still been told, and the purge goes ahead
    if (told.isErr())
      engine.log.warn("mesh.narrowing.failed", "onNarrowed threw; purging anyway", {
        cause: told.error,
      });
    await purgeQuietly(scope);
  };

  const purge = (narrowed: Narrowed, scope: PurgeScope): Promise<void> => {
    queue = queue.then(() => run(narrowed, scope));
    return queue;
  };

  const offGrants = grants.onRegistered((grant) => {
    if (grant.device !== self) return;
    const before = held;
    held = grant.partitions;
    for (const partition of grant.partitions) lost.delete(partition);
    // the first grant this device holds narrows nothing: before it, this device read nothing
    if (before === undefined) return;
    const dropped = new Set<PartitionKey>(before.filter((p) => !grant.partitions.includes(p)));
    if (dropped.size === 0) return;
    for (const partition of dropped) lost.add(partition);
    const kept = grant.partitions;
    queue = queue.then(async () => {
      await run({ partitions: [...dropped], tables: [] }, partitionsOut(dropped, self));
      rescope(engine, kept);
    });
  });

  /**
   * The partitions the authority ended this device's access to since its grant was issued. The
   * grant goes on naming them, because it is what this device's earlier writes are judged by;
   * what this device holds of them goes the way a narrower grant's would.
   */
  const withdrawn = (): readonly PartitionKey[] => {
    const own = grants.latest(self);
    if (own === undefined) return [];
    return own.partitions.filter((partition) => {
      const at = revokedAt(engine, partition, self);
      return at !== undefined && Temporal.Instant.compare(own.issuedAt, at) <= 0;
    });
  };
  const withdraw = (): void => {
    const fresh = new Set(withdrawn().filter((partition) => !lost.has(partition)));
    if (fresh.size === 0) return;
    for (const partition of fresh) lost.add(partition);
    const kept = (held ?? []).filter((partition) => !lost.has(partition));
    queue = queue.then(async () => {
      await run({ partitions: [...fresh], tables: [] }, partitionsOut(fresh, self));
      rescope(engine, kept);
    });
  };
  const offWithdrawals = engine.onFoldBatch((batch) => {
    if (batch.writeTables.has(RESERVED.revocations)) withdraw();
  });
  // a restart finds the withdrawals this device already folded, once its own grant is back
  const offRestored = grants.onRegistered((grant) => {
    if (grant.device === self) withdraw();
  });

  const offFolds = engine.onFoldBatch((batch) => {
    if (!ARRIVALS.has(batch.source) || lost.size === 0 || held === undefined) return;
    if (!wroteInto(engine, batch, lost)) return;
    const late = new Set(lost);
    queue = queue.then(() => purgeQuietly(partitionsOut(late, self)));
  });

  // a snapshot adopts its own scope once its rows are written, and that can be after the
  // rescope — unscoped, or the scope read before the purge — and one with no rows is no fold at
  // all; so any coverage taken on that reads wider than the grant is cut back again
  const offAdopt = engine.onAdopt((coverage) => {
    if (lost.size === 0 || held === undefined) return;
    if (!widerThan(coverage, lost)) return;
    const kept = held;
    queue = queue.then(() => {
      // a later grant may have given the partition back while this waited
      if (lost.size > 0 && widerThan(engine.coverage(), lost)) rescope(engine, kept);
    });
  });

  let then: () => Promise<void> = () => Promise.resolve();
  return {
    purge,
    /** Settles once every narrowing found so far has been purged — what persisting a grant waits on. */
    idle: (): Promise<void> => queue,
    /** What {@link close} waits for after the last purge: the grant writes queued behind them. */
    closeAfter: (last: () => Promise<void>): void => void (then = last),
    /** Stops watching, and settles once every purge and whatever {@link closeAfter} named is done. */
    close: async (): Promise<void> => {
      offGrants();
      offFolds();
      offAdopt();
      offWithdrawals();
      offRestored();
      await queue;
      await then();
    },
  };
}

/**
 * The blob cache a mesh runs on — the one it was given, or memory — and the watch over it: one
 * store, because a purge drops from the cache the blob surface reads (D45).
 */
export function createNarrowing(
  engine: Engine,
  grants: GrantRegistry,
  options: {
    readonly identity: { readonly peerId: PeerId };
    readonly blobStore?: BlobStore;
    readonly onNarrowed?: NarrowingDeps["onNarrowed"];
  },
) {
  const blobStore = options.blobStore ?? memoryBlobStore();
  const deps = { engine, self: options.identity.peerId, grants, blobs: blobStore };
  if (options.onNarrowed !== undefined) Object.assign(deps, { onNarrowed: options.onNarrowed });
  return { blobStore, narrowing: watchNarrowing(deps) };
}
