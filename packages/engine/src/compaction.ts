import type { PeerId, SchemaVersion, SeqNum } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";
import { Temporal, addToInstant } from "@syncmesh/temporal";

import type { CoverageTracker } from "./coverage.js";
import type { DocStore } from "./doc-log.js";
import type { EngineOptions } from "./options.js";
import type { StateCorrupt } from "./state-store.js";
import type { EventStore, StoreFailure } from "./store.js";
import type { Coverage, Cursors } from "./sync.js";

import { higherFloor } from "./coverage.js";
import { createMemoryDocStore } from "./doc-log-memory.js";
import { docAppends } from "./doc-log.js";
import { CompactionRefused, type HoldsNoTable } from "./errors.js";
import { EMPTY_COVERAGE } from "./sync.js";

/** What a peer last told us it holds, and when. */
export interface Ack {
  readonly cursors: Cursors;
  readonly at: Temporal.Instant;
  /** The schema the peer's build declared on that cursors frame (D31); absent when it declared none. */
  readonly schemaVersion?: SchemaVersion;
}

export interface CompactOptions {
  readonly now: Temporal.Instant;
  /** Events younger than this stay whatever the floor says, so a peer back from a short absence still delta-syncs. */
  readonly keepAtLeast?: Temporal.Duration;
  /** A peer silent for longer no longer pins the floor; if it returns below it, it rejoins from state (RFC-0015 §3). Absent, every peer ever heard from pins. */
  readonly forgetPeersAfter?: Temporal.Duration;
  /** Measured now: given, compaction runs only when `dueForCompaction` says the log has earned it, and otherwise removes nothing. Absent, the caller has already decided and it always runs. */
  readonly sizes?: LogSizes;
  /**
   * Keeps every tombstone. By default a run also drops the rows deleted at or below the stamp
   * every author's compaction floor has passed (`tombstoneFrontier`, gaps O1).
   */
  readonly keepTombstones?: boolean;
}

/** What the log costs a boot, against what the state it can be opened from costs instead. */
export interface LogSizes {
  /** Bytes of log above the persisted state — what a boot would have to refold. */
  readonly incrementalBytes: number;
  /** Bytes of persisted state — what a boot would open in its place. */
  readonly snapshotBytes: number;
}

/** Under this a snapshot is small enough that rewriting it costs less than deciding not to. */
const TINY_SNAPSHOT_BYTES = 1024;

/**
 * Whether the log has grown enough to be worth compacting — automerge-repo's rule, adopted in D05.
 * A count of events says nothing about a boot: a thousand one-cell edits refold faster than ten
 * events carrying a photo's worth of metadata. Bytes above the state are what a boot actually reads,
 * so bytes are what triggers.
 *
 * The decision is local by construction. It says when a device reclaims its own disk, never what
 * anyone concludes from the events, and compaction is unobservable (RFC-0015 §2) — so two peers
 * holding the same events converge whether one of them has compacted, both have, or neither.
 */
export const dueForCompaction = ({ incrementalBytes, snapshotBytes }: LogSizes): boolean =>
  incrementalBytes >= snapshotBytes || snapshotBytes < TINY_SNAPSHOT_BYTES;

export interface Compaction {
  readonly removed: number;
  /** Tombstones the run collected: rows dropped from the state and the state store. */
  readonly tombstones: number;
  /** The floor actually applied, after clamping to what the state store had persisted; empty when `sizes` said the log had not earned a compaction. */
  readonly floor: Coverage;
}

export type CompactError = CompactionRefused | StoreFailure | StateCorrupt | HoldsNoTable;

interface CompactDeps {
  readonly options: Pick<EngineOptions, "peerId" | "firstUnanswered" | "store" | "stateStore">;
  readonly acks: ReadonlyMap<PeerId, Ack>;
  /** Holds back every event with a doc change no persisted snapshot covers (RFC-0023 §8.3). */
  readonly docs: DocStore;
  /**
   * Whether {@link CompactDeps.docs} outlives the engine. When it does not, a reopened engine's
   * doc log starts empty over a log that still holds doc changes, so the clamp reads them from
   * the events instead.
   */
  readonly docsPersist: boolean;
  /**
   * Per author, a floor the engine itself holds: below this principal's last `undoDepth` writes
   * that carry doc changes, whose updates an undo will need again (§8.3, clause 3).
   */
  readonly held: () => Cursors;
}

/** The lowest cursor per author across the peers still counted; an author no peer has acked floors at 0. */
function ackFloor(acks: Iterable<Ack>, authors: Iterable<PeerId>): Cursors {
  const list = [...acks];
  const floor = new Map<PeerId, SeqNum>();
  if (list.length === 0) return floor;
  for (const author of authors) {
    let min: SeqNum | undefined;
    for (const ack of list) {
      const seq = ack.cursors.get(author);
      if (seq === undefined) {
        min = undefined;
        break;
      }
      if (min === undefined || seq < min) min = seq;
    }
    if (min !== undefined) floor.set(author, min);
  }
  return floor;
}

/**
 * Never above a hold: per author, the lower of the floor and the hold, and an author the floor
 * names but no hold does keeps the floor. The opposite of {@link clampToPersisted}, where absence
 * means nothing is persisted and so nothing may go.
 */
export const clampToHeld = (floor: Cursors, held: Cursors): Cursors => {
  const clamped = new Map<PeerId, SeqNum>();
  for (const [peer, seq] of floor) {
    const hold = held.get(peer);
    clamped.set(peer, hold !== undefined && hold < seq ? hold : seq);
  }
  return clamped;
};
/**
 * Whether this device's folded state could be thrown away and rebuilt from the log alone.
 *
 * **The question RFC-0022 rests on, and the answer is not always yes.** Compaction deletes events
 * once the state that stood for them was persisted — and only ever that far, which is what
 * {@link clampToPersisted} enforces. So below a compaction floor the folded state is not a cache
 * of the log: it is the **only copy**, and discarding it discards data no replay can recover.
 *
 * A device that has never compacted can refold everything, which is most devices for most of
 * their lives. One that has cannot, and its remedy is a peer rather than its own disk — which is
 * exactly what `openEngine` says when it finds an absent cache over a compacted log.
 *
 * A floor a snapshot install left (`EventStore.installedBelow`) does not count against it: the log
 * holds every event it was sent, so a rebuild is whole above that floor, and the engine names what
 * lies under it (`Engine.rebuiltBelow`) for the mesh to raise and fetch again from peers (gaps U33).
 *
 * Asked of the store rather than the engine because the caller is deciding whether to *open* one:
 * a schema change that wants a fresh state file has to know this before it discards the old.
 */
export const refoldable = (store: EventStore): Promise<Result<boolean, StoreFailure>> =>
  Result.gen(async function* () {
    const floor = yield* Result.await(store.compactedBelow());
    return Result.ok(floor.synced.size === 0 && floor.local.size === 0);
  });

/**
 * The uncovered floor the log's own doc changes imply, every one of them uncovered: what the
 * clamp falls back on when the doc log was kept in memory and may have been lost with a restart.
 */
const loggedDocFloor = (store: EventStore): Promise<Result<Cursors, StoreFailure>> =>
  Result.gen(async function* () {
    const events = yield* Result.await(store.all());
    const scratch = createMemoryDocStore();
    const appends = docAppends(
      events.map((e) => e.event),
      () => false,
    );
    yield* Result.await(scratch.append(appends.map((a) => a.entry)));
    return Result.ok(yield* Result.await(scratch.uncoveredFloor()));
  });

/** Never above what is persisted: a device cannot refold what it deleted. */
const clampToPersisted = (floor: Cursors, persisted: Cursors): Cursors => {
  const clamped = new Map<PeerId, SeqNum>();
  for (const [peer, seq] of floor) {
    const held = persisted.get(peer);
    if (held !== undefined) clamped.set(peer, seq < held ? seq : held);
  }
  return clamped;
};

const livePeers = (acks: ReadonlyMap<PeerId, Ack>, options: CompactOptions): Ack[] => {
  const { now, forgetPeersAfter } = options;
  if (forgetPeersAfter === undefined) return [...acks.values()];
  const since = addToInstant(now, forgetPeersAfter.negated());
  return [...acks.values()].filter((ack) => Temporal.Instant.compare(ack.at, since) >= 0);
};

export function compactLog(
  deps: CompactDeps,
  options: CompactOptions,
): Promise<Result<Compaction, CompactError>> {
  const { acks, docs, docsPersist, held } = deps;
  const { store, stateStore, peerId, firstUnanswered } = deps.options;
  const { now, keepAtLeast } = options;
  if (stateStore === undefined) {
    return Promise.resolve(
      Result.err(
        new CompactionRefused({ message: "no state store: the log is the only copy of state" }),
      ),
    );
  }
  if (options.sizes !== undefined && !dueForCompaction(options.sizes)) {
    return Promise.resolve(Result.ok({ removed: 0, tombstones: 0, floor: EMPTY_COVERAGE }));
  }
  return Result.gen(async function* () {
    const persisted = yield* Result.await(stateStore.loadCursors());
    const uncovered = yield* Result.await(docs.uncoveredFloor());
    const logged = docsPersist
      ? new Map<PeerId, SeqNum>()
      : yield* Result.await(loggedDocFloor(store));
    const synced = new Map(
      [uncovered, logged, held()].reduce(
        (floor, hold) => clampToHeld(floor, hold),
        clampToPersisted(
          ackFloor(livePeers(acks, options), persisted.synced.keys()),
          persisted.synced,
        ),
      ),
    );
    // A neighbouring device can acknowledge a write while the whole group is offline.
    // A snapshot of its effects cannot be submitted for the server's judgement.
    const own = synced.get(peerId);
    if (own !== undefined && firstUnanswered !== undefined) {
      const first = yield* Result.await(firstUnanswered(own));
      if (first === 1) synced.delete(peerId);
      else if (first !== undefined) {
        // SAFETY: the first unanswered sequence is greater than one here.
        synced.set(peerId, (first - 1) as SeqNum);
      }
    }
    const local = persisted.local;
    const olderThan = keepAtLeast === undefined ? now : addToInstant(now, keepAtLeast.negated());
    const a = yield* Result.await(store.compactBelow(synced, "synced", olderThan));
    const b = yield* Result.await(store.compactBelow(local, "local", olderThan));
    return Result.ok({ removed: a + b, tombstones: 0, floor: { synced, local } });
  });
}

/**
 * {@link compactLog} with the floor this device advertises kept as a plain value (D46): per
 * author the higher of what compaction removed — read back from what the store recorded, since a
 * run removes only events old enough and what was asked for is not what was removed — and the
 * floor a snapshot install left in the coverage ({@link CoverageTracker.adoptUnheld}), which the
 * state store persists with the cursors.
 */
export function createCompaction(
  deps: CompactDeps & {
    /** Collects the tombstones the floors now settle; answers how many (`collectTombstones`). */
    readonly collect: () => Promise<Result<number, StoreFailure>>;
  },
  coverage: CoverageTracker,
  compacted: Cursors | undefined,
) {
  let removed: Cursors = compacted ?? new Map();
  return {
    floor: () => higherFloor(removed, coverage.current().floor ?? new Map()),
    compact: (options: CompactOptions): Promise<Result<Compaction, CompactError>> =>
      Result.gen(async function* () {
        const ran = yield* Result.await(compactLog(deps, options));
        removed = higherFloor(
          removed,
          (yield* Result.await(deps.options.store.compactedBelow())).synced,
        );
        const skipped = options.sizes !== undefined && !dueForCompaction(options.sizes);
        if (skipped || options.keepTombstones === true) return Result.ok(ran);
        return Result.ok({ ...ran, tombstones: yield* Result.await(deps.collect()) });
      }),
  };
}
