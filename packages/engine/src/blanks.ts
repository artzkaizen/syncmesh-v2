import type {
  AdapterId,
  EventId,
  KeyedRecord,
  MergeSpec,
  PeerId,
  State,
  SyncEvent,
} from "@syncmesh/kernel";

import { docLineage, eventStamp, getRecord } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { CoverageTracker } from "./coverage.js";
import type { AtomicStores, JudgedReport } from "./engine.js";
import type { EngineError } from "./errors.js";
import type { FoldBatch } from "./fold.js";
import type { Hub } from "./listeners.js";
import type { WriteKeys } from "./state-store.js";
import type { EventStore, StoredEvent } from "./store.js";

import { createBlankIndex } from "./blank-index.js";
import { owedTotals, withoutOwed } from "./blank-owed.js";
import {
  blankRows,
  marked,
  rowsNamed,
  ruledOut,
  ruledOutFrom,
  withoutWrites,
} from "./blank-rows.js";
import { docAppends, recordDocs } from "./doc-log.js";
import { BlankRefused, ListenerFailure } from "./errors.js";
import { createHub } from "./listeners.js";
import { unfold } from "./residency.js";
import { rowWrites } from "./state-store.js";
import { StoreFailure, orThrow } from "./store.js";

export interface BlankDeps {
  /**
   * `keyHolder` is the device whose blanks this engine believes; absent, it believes none. With
   * rows on demand the engine never folded what it blanks, and no row is rebuilt.
   */
  readonly options: {
    readonly keyHolder?: PeerId | undefined;
    readonly rows?: string;
    readonly store: Pick<EventStore, "all">;
  };
  readonly merge?: MergeSpec | undefined;
  readonly hasAdapter: (adapter: AdapterId) => boolean;
  readonly coverage: CoverageTracker;
  readonly getState: () => State;
  readonly setState: (next: State) => void;
  /** The stores in one transaction, with no write running beside it (the gate's exclusive turn). */
  readonly exclusive: <T>(fn: (scoped: AtomicStores) => Promise<T>) => Promise<T>;
  readonly folds: Hub<FoldBatch>;
  readonly stored: Hub<readonly StoredEvent[]>;
  readonly errors: Hub<EngineError>;
}

/** What is said of a blank made from another write than the one this log holds under its number. */
const anotherWrite = (event: SyncEvent): BlankRefused =>
  new BlankRefused({
    id: event.id,
    signer: event.blank?.signer ?? event.peerId,
    message: `a blank for ${event.id} rules out another write than the one this device holds under that number: the write here is left as it is`,
  });

/**
 * The engine's half of a blank (plan/api-redesign.md, 15.0 part 3): the key holder's entry is
 * stored at the id of the event it rules out, so the author's run passes it and a peer asking
 * for that event is handed the blank. An event this device holds at that id leaves the log, and
 * what it wrote leaves the rows.
 */
export function createBlanking(deps: BlankDeps) {
  const { merge, hasAdapter, coverage, getState, setState } = deps;
  const { keyHolder } = deps.options;
  /** Told the events a blank displaced from the log, once the transaction has committed. */
  const displaced = createHub<readonly StoredEvent[]>((cause) =>
    deps.errors.emit(
      new ListenerFailure({ hook: "onDisplaced", message: "onDisplaced listener threw", cause }),
    ),
  );
  const holdsRows = deps.options.rows !== "on-demand";
  const owed = owedTotals();
  const index = createBlankIndex({ store: deps.options.store, holdsRows, merge });

  /** One batch's blanks this device believes, apart from its events; the rest are said and dropped. */
  const sort = (entries: readonly StoredEvent[]) => {
    const events: StoredEvent[] = [];
    const blanks: StoredEvent[] = [];
    for (const entry of entries) {
      const { blank } = entry.event;
      if (blank === undefined) events.push(entry);
      else if (blank.signer === keyHolder && entry.sig !== undefined) blanks.push(entry);
      else
        deps.errors.emit(
          new BlankRefused({
            id: entry.event.id,
            signer: blank.signer,
            message: `a blank for ${entry.event.id} is signed by ${blank.signer}, which is not this device's key holder`,
          }),
        );
    }
    return { events, blanks };
  };

  /** Whether this device's rows still show the write a blank rules out. */
  const shows = ({ event }: StoredEvent): boolean => {
    const stamp = eventStamp(event);
    for (const [table, keys] of blankRows(event))
      for (const key of keys) if (marked(getRecord(getState(), table, key), stamp)) return true;
    return false;
  };

  /** {@link ruledOutFrom} what the log holds now, read in `scoped`; the blanks it holds are noted. */
  const ruledOutBy = async (
    scoped: AtomicStores,
    blanks: readonly StoredEvent[],
    stale: readonly StoredEvent[],
  ) => {
    const held = orThrow(await scoped.events.all());
    index.read(held);
    return ruledOutFrom(held, blanks, stale);
  };

  /** Takes the displaced events out of the log and the ruled-out writes out of the rows, in `scoped`. */
  const displace = async (
    scoped: AtomicStores,
    found: Awaited<ReturnType<typeof ruledOutBy>>,
  ): Promise<WriteKeys> => {
    const { displaced, gone, keys, kept } = found;
    orThrow(await scoped.events.evict(displaced.map(({ event }) => event.id)));
    if (!holdsRows) return new Map();
    owed.note(getState(), gone, merge);
    const drafted = withoutWrites(getState(), gone, kept, merge);
    // a document's history is rebuilt only for a row a displaced write edited as a document
    const edited = rowsNamed(
      gone.flatMap((write) =>
        write.event?.changes.some((change) => change.kind === "doc") === true ? [write] : [],
      ),
    );
    const docs = docAppends(kept, hasAdapter).filter(
      ({ entry }) => edited.get(entry.table)?.has(entry.key) === true,
    );
    const writes = [
      await scoped.state?.remove(keys),
      await scoped.state?.commit(rowWrites(drafted, keys), coverage.current()),
      edited.size === 0 ? undefined : await scoped.docs?.forget(edited),
      scoped.docs === undefined || edited.size === 0
        ? undefined
        : await recordDocs(
            scoped.docs,
            docs,
            (doc) => docLineage(getRecord(drafted, doc.table, doc.key), doc.column),
            hasAdapter,
          ),
    ];
    for (const written of writes) if (written?.isErr() === true) throw written.error;
    // again from the state as it is now, with no await before it is set: what a repair merged in
    // while the stores were written is kept, outside the rows named
    setState(withoutWrites(getState(), gone, kept, merge));
    return keys;
  };

  /**
   * Stores the blanks this log does not hold as blanks yet, each in place of the event it rules
   * out, and takes what each ruled out from the rows: by the blank's own stamp, whether or not
   * the log still holds the event. Answers the ones stored now.
   */
  const take = (
    blanks: readonly StoredEvent[],
  ): Promise<Result<readonly StoredEvent[], StoreFailure>> =>
    Result.tryPromise({
      try: async () => {
        const noted: StoredEvent[] = [];
        /** The blanks of writes other than the one this log holds under their number. */
        const mismatched: StoredEvent[] = [];
        const { fresh, keys, gone } = await deps
          .exclusive(async (scoped) => {
            const ids = blanks.map(({ event }) => event.id);
            const held = new Set<EventId>();
            for (const id of ids) if (orThrow(await scoped.events.has(id))) held.add(id);
            const unseen = blanks.filter(({ event }) => !held.has(event.id));
            const maybe = blanks.filter(
              ({ event }) => held.has(event.id) && !index.holds(event.id),
            );
            const stale = holdsRows ? unseen.filter(shows) : [];
            const found =
              maybe.length + stale.length === 0
                ? undefined
                : await ruledOutBy(scoped, maybe, stale);
            const over = new Set(found?.displaced.map(({ event }) => event.id));
            const fresh = [...unseen, ...maybe.filter(({ event }) => over.has(event.id))];
            const others = new Set(found?.other.map(({ event }) => event.id));
            mismatched.push(...maybe.filter(({ event }) => others.has(event.id)));
            // a write the log does not hold may still be in a counter's totals: owed to the key holder
            if (holdsRows)
              owed.note(
                getState(),
                unseen.map(({ event }) => ruledOut(event)),
                merge,
              );
            const keys =
              found === undefined || found.gone.length === 0
                ? undefined
                : await displace(scoped, found);
            orThrow(await scoped.events.appendBatch(fresh));
            noted.push(...fresh);
            for (const { event } of fresh) coverage.note(event);
            // the run the blanks closed is persisted with them, where rows were not written above
            if (fresh.length > 0 && scoped.state !== undefined)
              orThrow(await scoped.state.commit([], coverage.current()));
            return { fresh, keys, gone: found?.displaced ?? [] };
          })
          .catch((cause: unknown) => {
            unfold(coverage, noted);
            throw cause;
          });
        for (const entry of fresh) index.note(entry);
        for (const { event } of mismatched) deps.errors.emit(anotherWrite(event));
        if (gone.length > 0) displaced.emit(gone);
        return announce(fresh, keys);
      },
      catch: (cause) =>
        cause instanceof StoreFailure
          ? cause
          : new StoreFailure({ message: "a blank could not be stored", cause }),
    });

  const announce = (fresh: readonly StoredEvent[], keys: WriteKeys | undefined) => {
    if (keys !== undefined && keys.size > 0)
      deps.folds.emit({
        source: "repair",
        eventCount: fresh.length,
        writeTables: new Set(keys.keys()),
        writeKeys: keys,
      });
    if (fresh.length > 0) deps.stored.emit(fresh);
    return fresh;
  };

  /**
   * The state before the key holder's records for rows a blank named are joined: a counter total
   * this device could not take a ruled-out write back out of is dropped, so the key holder's
   * total for that author is the one the join keeps.
   */
  const beforeHolderRows = (state: State, rows: readonly KeyedRecord[]): State =>
    withoutOwed(state, rows, owed, merge);

  return { sort, take, ...index.api, beforeHolderRows, onDisplaced: displaced.subscribe };
}

type Receive = (entries: readonly StoredEvent[]) => Promise<Result<JudgedReport, StoreFailure>>;

/**
 * `receive`, with the blanks of a batch stored apart from its events: a blank is the key holder's
 * word and is not judged by the ladder, and it may displace an event the log holds. A blank
 * stored now is counted as folded and named in `stored`.
 */
export const blankingReceive = (deps: BlankDeps, receive: Receive) => {
  const blanking = createBlanking(deps);
  const receiveJudged: Receive = async (entries) => {
    const { events, blanks } = blanking.sort(entries);
    if (blanks.length === 0 && events.length === entries.length) return receive(entries);
    const taken = blanks.length === 0 ? Result.ok([]) : await blanking.take(blanks);
    if (taken.isErr()) return Result.err(taken.error);
    const fresh = taken.value;
    return (await receive(events)).map((report) => ({
      ...report,
      folded: report.folded + fresh.length,
      skipped: report.skipped + (entries.length - events.length - fresh.length),
      stored: [...fresh.map(({ event }) => event.id), ...report.stored],
    }));
  };
  const { blanksBy, blanksHeld, unblanked, beforeHolderRows, onDisplaced } = blanking;
  return { receiveJudged, blanksBy, blanksHeld, unblanked, beforeHolderRows, onDisplaced };
};
