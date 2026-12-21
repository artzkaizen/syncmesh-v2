import type {
  AdapterId,
  EventId,
  MergeSpec,
  PeerId,
  RowKey,
  State,
  TableName,
} from "@syncmesh/kernel";

import {
  applyChange,
  docLineage,
  eventStamp,
  getRecord,
  mergeRecord,
  recordWithout,
  withoutEntries,
} from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { CoverageTracker } from "./coverage.js";
import type { AtomicStores, JudgedReport } from "./engine.js";
import type { EngineError } from "./errors.js";
import type { FoldBatch } from "./fold.js";
import type { Hub } from "./listeners.js";
import type { WriteKeys } from "./state-store.js";
import type { EventStore, StoredEvent } from "./store.js";

import { foldable } from "./columns.js";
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

/** The rows a set of displaced events and the blanks over them name. */
const rowsNamed = (
  displaced: readonly StoredEvent[],
  blanks: readonly StoredEvent[],
): Map<TableName, Set<RowKey>> => {
  const keys = new Map<TableName, Set<RowKey>>();
  const add = (table: TableName, key: RowKey) =>
    void keys.set(table, (keys.get(table) ?? new Set()).add(key));
  for (const { event } of displaced)
    for (const change of event.changes) if (foldable(change)) add(change.table, change.key);
  for (const { event } of blanks)
    for (const [table, key] of event.blank?.touched ?? []) add(table, key);
  return keys;
};

/**
 * `state` with each row in `keys` as it stands once the displaced writes are out of it: what
 * those writes stamped is taken out of the record, and the events still held for the row are
 * joined back in, so a value one of them overwrote is back.
 */
const withoutWrites = (
  state: State,
  keys: WriteKeys,
  displaced: readonly StoredEvent[],
  kept: readonly StoredEvent[],
  merge: MergeSpec | undefined,
): State => {
  let next = state;
  for (const [table, set] of keys) {
    const records = next.get(table);
    if (records === undefined) continue;
    const left = [...set].map((key) => {
      let record = records.get(key);
      for (const { event } of displaced)
        record = record === undefined ? undefined : recordWithout(record, eventStamp(event));
      return [key, record] as const;
    });
    next = new Map(next).set(table, withoutEntries(records, set));
    for (const [key, record] of left)
      if (record !== undefined) next = mergeRecord(next, table, key, record, merge);
  }
  let joined: State = next;
  for (const { event } of kept) {
    const stamp = eventStamp(event);
    for (const change of event.changes)
      if (foldable(change) && keys.get(change.table)?.has(change.key) === true)
        joined = applyChange(joined, change, stamp, merge, event.partition);
  }
  return joined;
};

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
  /** The blanks this log holds, by id; `undefined` before the log was read for them. */
  let known: Map<EventId, StoredEvent> | undefined;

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

  /** The events the log holds at these blanks' ids, and the events still held for their rows. */
  const displacedBy = async (scoped: AtomicStores, blanks: readonly StoredEvent[]) => {
    const held = orThrow(await scoped.events.all());
    known = new Map(
      held.flatMap((entry) => (entry.event.blank === undefined ? [] : [[entry.event.id, entry]])),
    );
    const ids = new Set(blanks.map(({ event }) => event.id));
    const displaced = held.filter(({ event }) => ids.has(event.id) && event.blank === undefined);
    const keys = rowsNamed(displaced, blanks);
    const gone = new Set(displaced.map(({ event }) => event.id));
    const kept = held.filter(
      ({ event }) =>
        !gone.has(event.id) &&
        event.changes.some((change) => keys.get(change.table)?.has(change.key) === true),
    );
    return { displaced, keys, kept };
  };

  /** Takes the displaced events out of the log and their writes out of the rows, in `scoped`. */
  const displace = async (
    scoped: AtomicStores,
    found: Awaited<ReturnType<typeof displacedBy>>,
  ): Promise<WriteKeys> => {
    const { displaced, keys, kept } = found;
    orThrow(await scoped.events.evict(displaced.map(({ event }) => event.id)));
    if (!holdsRows) return new Map();
    const drafted = withoutWrites(getState(), keys, displaced, kept, merge);
    const docs = docAppends(
      kept.map(({ event }) => event),
      hasAdapter,
    ).filter(({ entry }) => keys.get(entry.table)?.has(entry.key) === true);
    const writes = [
      await scoped.state?.remove(keys),
      await scoped.state?.commit(rowWrites(drafted, keys), coverage.current()),
      await scoped.docs?.forget(keys),
      scoped.docs === undefined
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
    setState(withoutWrites(getState(), keys, displaced, kept, merge));
    return keys;
  };

  /**
   * Stores the blanks this log does not hold as blanks yet, each in place of the event it rules
   * out. Answers the ones stored now.
   */
  const take = (
    blanks: readonly StoredEvent[],
  ): Promise<Result<readonly StoredEvent[], StoreFailure>> =>
    Result.tryPromise({
      try: async () => {
        const noted: StoredEvent[] = [];
        const { fresh, keys, gone } = await deps
          .exclusive(async (scoped) => {
            const ids = blanks.map(({ event }) => event.id);
            const held = new Set<EventId>();
            for (const id of ids) if (orThrow(await scoped.events.has(id))) held.add(id);
            const unseen = blanks.filter(({ event }) => !held.has(event.id));
            const maybe = blanks.filter(
              ({ event }) => held.has(event.id) && known?.has(event.id) !== true,
            );
            const found = maybe.length === 0 ? undefined : await displacedBy(scoped, maybe);
            const over = new Set(found?.displaced.map(({ event }) => event.id));
            const fresh = [...unseen, ...maybe.filter(({ event }) => over.has(event.id))];
            const keys =
              found === undefined || over.size === 0 ? undefined : await displace(scoped, found);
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
        for (const entry of fresh) known?.set(entry.event.id, entry);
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

  /** The blanks this log holds that stand for one author's writes. */
  const blanksBy = async (
    author: PeerId,
  ): Promise<Result<readonly StoredEvent[], StoreFailure>> => {
    if (known === undefined) {
      const held = await deps.options.store.all();
      if (held.isErr()) return Result.err(held.error);
      known ??= new Map(
        held.value.flatMap((entry) =>
          entry.event.blank === undefined ? [] : [[entry.event.id, entry]],
        ),
      );
    }
    return Result.ok([...known.values()].filter(({ event }) => event.peerId === author));
  };

  return { sort, take, blanksBy, onDisplaced: displaced.subscribe };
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
  return { receiveJudged, blanksBy: blanking.blanksBy, onDisplaced: blanking.onDisplaced };
};
