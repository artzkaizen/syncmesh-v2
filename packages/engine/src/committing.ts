import type { AtomicStores } from "./engine.js";
import type { OnDemandRows } from "./on-demand.js";
import type { WriteKeys } from "./state-store.js";
import type { StoredEvent } from "./store.js";

/** One transaction over the engine's stores, counted for telemetry: `reportCommits`' shape. */
type Durably = <T>(
  fn: (scoped: AtomicStores) => Promise<T>,
  events: (outcome: T) => number,
) => Promise<T>;

/** What a transaction's body is handed beside its stores. */
export interface Committing {
  /** Says these entries were folded in this transaction: taken back out if it does not commit. */
  readonly note: (entries: readonly StoredEvent[]) => void;
}

export interface CommittingDeps {
  readonly durably: Durably;
  /** The rows held in memory, on an engine that loads the rest on demand. */
  readonly rows: OnDemandRows | undefined;
  /** Takes events back out of the coverage: their transaction did not commit. */
  readonly unfold: (entries: readonly StoredEvent[]) => void;
}

/**
 * The engine's write transaction with memory kept true to it: what a transaction folded and did
 * not commit is taken back out of the coverage, and, with rows on demand, the rows it touches are
 * read fresh inside it and put back as they were when its body throws.
 */
export function createCommitting(deps: CommittingDeps) {
  const { durably, rows, unfold } = deps;
  return {
    /** `durably`, with whatever a transaction that did not commit folded taken back out. */
    committing: async <T>(
      fn: (scoped: AtomicStores, tx: Committing) => Promise<T>,
      events: (outcome: T) => number,
    ): Promise<T> => {
      const noted: StoredEvent[] = [];
      try {
        return await durably(
          (scoped) => fn(scoped, { note: (e) => void noted.push(...e) }),
          events,
        );
      } catch (cause) {
        unfold(noted);
        throw cause;
      }
    },
    /**
     * Runs `body` with the rows `keys` names held in memory, read through the transaction
     * `scoped` is in. On an engine that holds every row it only runs `body`.
     */
    withRows: async <T>(
      scoped: AtomicStores,
      keys: () => WriteKeys,
      body: () => Promise<T>,
    ): Promise<T> => {
      if (rows === undefined) return body();
      const named = keys();
      const release = await rows.hold(named, { from: scoped.state, fresh: true });
      const before = rows.records(named);
      try {
        return await body();
      } catch (cause) {
        rows.restore(before);
        throw cause;
      } finally {
        release();
      }
    },
  };
}

export type CommittingPath = ReturnType<typeof createCommitting>;
