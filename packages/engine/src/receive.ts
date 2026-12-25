import type { HlcClock, PeerId } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { CommittingPath } from "./committing.js";
import type { AtomicStores, FoldBatch, FoldSource, JudgedReport, Quarantined } from "./engine.js";
import type { PersistInto } from "./fold.js";
import type { Hub } from "./listeners.js";
import type { OnDemandRows } from "./on-demand.js";
import type { OwnFloor } from "./own-position.js";
import type { StoredEvent } from "./store.js";

import { readKeys } from "./on-demand.js";
import { StoreFailure, orThrow } from "./store.js";

/** What `admit` made of a batch: the events to store, and the ones it parked with their verdicts. */
export interface Admitted {
  readonly fresh: readonly StoredEvent[];
  readonly quarantined: number;
  readonly refused: readonly Quarantined[];
}

export interface ReceiveDeps extends CommittingPath {
  readonly peerId: PeerId;
  readonly clock: HlcClock;
  readonly ownFloor: OwnFloor;
  readonly rows: OnDemandRows | undefined;
  readonly admitEntries: (
    entries: readonly StoredEvent[],
  ) => Promise<Result<Admitted, StoreFailure>>;
  readonly fold: (entries: readonly StoredEvent[], source: FoldSource) => FoldBatch;
  readonly persist: (batch: FoldBatch, into: PersistInto) => Promise<void>;
  readonly notify: (batch: FoldBatch, folded?: readonly StoredEvent[]) => void;
  readonly stored: Hub<readonly StoredEvent[]>;
}

/** What escaped an `atomic` body: a store's own failure as itself, anything else wrapped. */
export const asStoreFailure = (cause: unknown): StoreFailure =>
  cause instanceof StoreFailure
    ? cause
    : new StoreFailure({ message: "the write's transaction failed", cause });

/**
 * A peer's events into the engine: judged, stored and folded. With rows on demand all three
 * happen in one transaction, against the rows the batch touches, read there in one query;
 * otherwise the batch is judged against memory first, and stored and folded in one transaction.
 */
export function createReceivePath(deps: ReceiveDeps) {
  const { peerId, clock, ownFloor, rows, fold, persist, notify, committing, withRows } = deps;

  /** What a batch's admitted events do to the clock and to this device's own numbering. */
  const heard = (fresh: readonly StoredEvent[]): void => {
    for (const { event } of fresh) {
      clock.receive(event.hlc);
      // an own event taken back (see `admit`): a write this device made, so never numbered over
      if (event.peerId === peerId) ownFloor.raise(Number(event.seqNum));
    }
  };

  /** Judges a batch inside its transaction, with the rows it reads loaded as it asks for them. */
  const judgeInside = async (
    held: OnDemandRows,
    scoped: AtomicStores,
    entries: readonly StoredEvent[],
  ): Promise<Admitted> => {
    const admitted = orThrow(
      await held.read(() => deps.admitEntries(entries), { from: scoped.state }),
    );
    heard(admitted.fresh);
    return admitted;
  };

  const receiveBatch = (
    entries: readonly StoredEvent[],
  ): Promise<Result<JudgedReport, StoreFailure>> =>
    Result.gen(async function* () {
      const judged =
        rows === undefined ? yield* Result.await(deps.admitEntries(entries)) : undefined;
      if (judged !== undefined) heard(judged.fresh);
      const taken = yield* Result.await(
        Result.tryPromise({
          try: () =>
            committing(
              (scoped, tx) =>
                withRows(
                  scoped,
                  () => readKeys(entries.map((entry) => entry.event)),
                  async () => {
                    // SAFETY: `judged` is absent exactly when `rows` is present
                    const admitted =
                      judged ?? (await judgeInside(rows as OnDemandRows, scoped, entries));
                    orThrow(await scoped.events.appendBatch(admitted.fresh));
                    tx.note(admitted.fresh);
                    const folded = fold(admitted.fresh, "remote");
                    await persist(folded, scoped);
                    return { admitted, folded };
                  },
                ),
              (done) => done.folded.eventCount,
            ),
          catch: asStoreFailure,
        }),
      );
      const { fresh, quarantined, refused } = taken.admitted;
      notify(taken.folded, fresh);
      const travelling = fresh.filter((entry) => entry.event.local !== true);
      if (travelling.length > 0) deps.stored.emit(travelling);
      return Result.ok({
        folded: fresh.length,
        skipped: entries.length - fresh.length - quarantined,
        quarantined,
        stored: fresh.map((entry) => entry.event.id),
        refused,
      });
    });

  /** Folds entries the log already holds, with the rows they touch read in the same transaction. */
  const replay = (entries: readonly StoredEvent[]): Promise<Result<void, StoreFailure>> =>
    Result.tryPromise({
      try: () =>
        committing(
          (scoped, tx) =>
            withRows(
              scoped,
              () => readKeys(entries.map((entry) => entry.event)),
              async () => {
                tx.note(entries);
                await persist(fold(entries, "boot"), scoped);
              },
            ),
          () => entries.length,
        ),
      catch: asStoreFailure,
    });

  return { receiveBatch, replay };
}
