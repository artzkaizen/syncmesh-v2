import type { DocColumns, RowKey, RowRecord, State, SyncEvent, TableName } from "@syncmesh/kernel";

import {
  docLineage,
  emptyState,
  getRecord,
  keyedRecords,
  parseLineageCells,
} from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { Engine, EngineOptions } from "./engine.js";
import type { RowWrite, StateStore } from "./state-store.js";
import type { EventStore, StoredEvent } from "./store.js";
import type { Coverage, Cursors } from "./sync.js";

import { checkCounterState } from "./counter-rows.js";
import { heldBelowCursors } from "./coverage.js";
import { docColumnWrites, rowDocs } from "./doc-column.js";
import { docAppends, recordDocs } from "./doc-log.js";
import { createEngine } from "./engine.js";
import { residentTables } from "./residency.js";
import { StateCorrupt, allRows, rowWrites, eventWriteKeys } from "./state-store.js";
import { StoreFailure, orThrow } from "./store.js";
import { strandedWrites } from "./stranded.js";
import { EMPTY_COVERAGE, heldRuns } from "./sync.js";

/** The tables of `state` that declare a doc column, and no others. */
const docTables = (state: State, docs: DocColumns): State =>
  new Map(
    [...docs.keys()].flatMap((table) => {
      const records = state.get(table);
      return records === undefined ? [] : [[table, records] as const];
    }),
  );

/**
 * Writes the document columns of `rows`: the commit projects rows without their documents' bytes,
 * so a rebuilt state, or a row the replayed tail wrote, takes its column back from the snapshot
 * held of the winning lineage (RFC-0023 §6.1).
 */
function restoreDocColumns(
  docStore: EngineOptions["docStore"],
  docs: EngineOptions["docs"],
  stateStore: StateStore,
  state: State,
  rows: readonly RowWrite[],
): Promise<Result<void, StoreFailure>> {
  const reseated = rowDocs(rows, docs);
  const write = stateStore.writeDocColumns;
  if (docStore === undefined || write === undefined || reseated.length === 0)
    return Promise.resolve(Result.ok(undefined));
  return docColumnWrites(docStore, reseated, (doc) =>
    docLineage(getRecord(state, doc.table, doc.key), doc.column),
  ).then((writes) => (writes.isOk() ? write(writes.value) : writes));
}

/**
 * Commits what a boot folded and writes the document columns of the rows it committed.
 *
 * **With `atomic`, both land in one transaction.** The commit advances the cursors past the tail,
 * so a crash between it and the columns would leave the next boot nothing to replay, and every
 * column of a rebuilt row `NULL` until its document happened to be materialised again.
 *
 * **Without `atomic`, every document column the state holds is written afresh**, not only the
 * committed rows': each store commits on its own there, so any earlier write (a fold, a snapshot
 * install, a repair, this boot) may have died between its rows and their columns, and boot is
 * where that protocol finishes the interrupted work (`EngineOptions.atomic`). It costs one
 * snapshot read and one column write per document per boot.
 */
function seat(
  options: EngineOptions,
  stateStore: StateStore,
  engine: Engine,
  rows: readonly RowWrite[],
  rebuilt: boolean,
): Promise<Result<void, StoreFailure>> {
  const { atomic, docStore, docs } = options;
  const state = engine.state();
  const commit = (into: StateStore) =>
    rebuilt || rows.length > 0
      ? into.commit(rows, engine.coverage())
      : Promise.resolve(Result.ok<void, StoreFailure>(undefined));
  if (atomic === undefined)
    return Result.gen(async function* () {
      yield* Result.await(commit(stateStore));
      const held = docs === undefined ? [] : allRows(docTables(state, docs));
      yield* Result.await(restoreDocColumns(docStore, docs, stateStore, state, held));
      return Result.ok(undefined);
    });
  if (!rebuilt && rows.length === 0) return Promise.resolve(Result.ok(undefined));
  return Result.tryPromise({
    try: () =>
      atomic(async (scoped) => {
        const into = scoped.state ?? stateStore;
        orThrow(await commit(into));
        // the doc store the running engine reads (`docPath.within`): the transaction's only
        // when the engine was given one, so a boot without `docStore` restores nothing, as
        // without `atomic`
        const held = docStore === undefined ? undefined : (scoped.docs ?? docStore);
        orThrow(await restoreDocColumns(held, docs, into, state, rows));
      }),
    // a store failure inside the transaction, rolling the commit back with it
    catch: (cause) =>
      cause instanceof StoreFailure
        ? cause
        : new StoreFailure({ message: "the boot's commit failed", cause }),
  });
}

/** What `createEngine` starts from: persisted state, what it covers, and the log tail above it. */
export interface Boot {
  readonly state: State;
  readonly coverage: Coverage;
  /** Entries, not events: the feed chain a boot rebuilds is over the bytes each author signed. */
  readonly replay: readonly StoredEvent[];
  /** Per author, the highest synced sequence compaction removed (`compactedBelow`); absent is none. */
  readonly compacted?: Cursors;
  /**
   * The synced events the log holds between the held run and the cursors (D32, U38): what a scoped
   * device folded past a hole, read back so the held run closes over them when the hole fills.
   */
  readonly held?: readonly SyncEvent[];
  /**
   * The floor the log records a snapshot install left (`EventStore.installedBelow`, gaps U33):
   * what {@link Engine.rebuiltBelow} measures the coverage against. Absent is none.
   */
  readonly installed?: Cursors;
}

interface Cached {
  readonly state: State;
  readonly coverage: Coverage;
}

/**
 * Boots an engine over its stores: opens persisted state when there is one, folds only the log above
 * its coverage, and moves the clock past the highest stored stamp before any write is numbered.
 * A corrupt or absent state store is rebuilt from the whole log — unless the log has been compacted,
 * in which case boot fails with `StateCorrupt` rather than open a partial state. A state that took
 * rows from a snapshot install (its cursors carry a floor, and the log records it as
 * `installedBelow`) is rebuilt too, without those rows, and the engine says what it lacks
 * ({@link Engine.rebuiltBelow}): the mesh raises it as a `$recovery` issue and fetches it again
 * from its peers (gaps U33, D46).
 *
 * **It also audits the log for writes this device can never send** ({@link StrandedWrites}) and
 * reports them on `options.onError`. Boot is the moment that matters: opening a log under a key
 * different from the one that wrote part of it is what strands those events, and it is the last
 * point at which anybody could still be told. It reports rather than refuses — every database
 * this has already happened to would be bricked by a refusal, and the events are folded and
 * standing in the state either way — so a caller that wants to *stop* is told in time to.
 */
export function openEngine(
  options: EngineOptions,
): Promise<Result<Engine, StoreFailure | StateCorrupt>> {
  const { store, stateStore, clock } = options;
  return Result.gen(async function* () {
    for (const report of yield* Result.await(strandedWrites(store, options.peerId)))
      options.onError?.(report);
    const cached =
      stateStore === undefined ? undefined : yield* Result.await(load(store, stateStore, options));
    const state = cached?.state ?? emptyState();
    yield* checkCounterState(state, options.merge);
    const coverage = cached?.coverage ?? EMPTY_COVERAGE;
    const synced = yield* Result.await(store.allSince(coverage.synced, "synced"));
    const local = yield* Result.await(store.allSince(coverage.local, "local"));
    const replay = [...synced, ...local];
    const held = yield* Result.await(heldTail(store, coverage));
    const max = yield* Result.await(store.maxHlc());
    if (max !== undefined) clock.receive(max);
    const compacted = (yield* Result.await(store.compactedBelow())).synced;
    const installed = yield* Result.await(store.installedBelow());

    if (options.rows === "on-demand") {
      const tail = { state, coverage, replay, compacted, held, installed };
      return Result.ok(yield* Result.await(openOnDemand(options, tail)));
    }
    const engine = createEngine({
      ...options,
      boot: { state, coverage, replay, compacted, held, installed },
    });
    if (stateStore !== undefined) {
      const rows =
        cached === undefined
          ? allRows(engine.state())
          : rowWrites(engine.state(), eventWriteKeys(replay.map((entry) => entry.event)));
      yield* Result.await(seat(options, stateStore, engine, rows, cached === undefined));
    }
    // the replayed tail's doc entries, for a log that was appended outside a transaction with them;
    // a re-append of what is already there is a no-op, so an atomic store loses nothing by it
    const { docStore, docAdapters } = options;
    if (docStore !== undefined) {
      const state = engine.state();
      yield* Result.await(
        recordDocs(
          docStore,
          docAppends(
            replay.map((entry) => entry.event),
            (adapter) => docAdapters?.has(adapter) === true,
          ),
          (doc) => docLineage(getRecord(state, doc.table, doc.key), doc.column),
          (adapter) => docAdapters?.has(adapter) === true,
        ),
      );
    }
    return Result.ok(engine);
  });
}

/** Rows as a state: what an engine that loads rows on demand starts with, its resident tables. */
const rowsState = (rows: readonly RowWrite[]): State => {
  const state = new Map<TableName, Map<RowKey, RowRecord>>();
  for (const { table, key, record } of rows)
    state.set(table, (state.get(table) ?? new Map<RowKey, RowRecord>()).set(key, record));
  return state;
};

/** Events folded per transaction when an engine that loads rows on demand folds its log's tail. */
const REPLAY_BATCH = 500;

/**
 * An engine that loads rows on demand, opened: it starts with no row in memory, and the log's
 * tail above the state's cursors is folded in transactions that read the rows they touch.
 */
function openOnDemand(
  options: EngineOptions,
  boot: Boot,
): Promise<Result<Engine, StoreFailure | StateCorrupt>> {
  return Result.gen(async function* () {
    // what it starts with in memory is its resident tables, and nothing else
    const engine = createEngine({ ...options, boot: { ...boot, replay: [] } });
    const refold = engine["~replay"];
    for (let at = 0; refold !== undefined && at < boot.replay.length; at += REPLAY_BATCH)
      yield* Result.await(refold(boot.replay.slice(at, at + REPLAY_BATCH)));
    return Result.ok(engine);
  });
}

/**
 * The log between the held run and the cursors: every synced event above the run a receipt signs
 * and at or below the cursor, which boot does not replay. Read only when the run can stand below
 * the cursors ({@link heldBelowCursors}); empty otherwise.
 */
function heldTail(
  store: EventStore,
  coverage: Coverage,
): Promise<Result<readonly SyncEvent[], StoreFailure>> {
  if (!heldBelowCursors(coverage)) return Promise.resolve(Result.ok([]));
  return store
    .allSince(heldRuns(coverage), "synced")
    .then((read) =>
      read.map((entries) =>
        entries
          .map((entry) => entry.event)
          .filter((event) => event.seqNum <= (coverage.synced.get(event.peerId) ?? 0)),
      ),
    );
}

/**
 * What an engine that loads rows on demand reads at open: the cursors, and the few tables it
 * keeps whole. A row is checked when a batch reads it, and nothing here clears the state to fold
 * it again: a damaged database is restored from a backup.
 */
function loadOnDemand(
  stateStore: StateStore,
  options: Pick<EngineOptions, "resident">,
): Promise<Result<Cached | undefined, StoreFailure | StateCorrupt>> {
  return Result.gen(async function* () {
    if (yield* Result.await(stateStore.isEmpty())) return Result.ok(undefined);
    const coverage = yield* Result.await(stateStore.loadCursors());
    const kept = stateStore.loadTables?.([...residentTables(options)]);
    const held = kept === undefined ? [] : yield* Result.await(kept);
    return Result.ok({ state: rowsState(held), coverage });
  });
}

/** The cache if it is usable; `undefined` when it is empty or was corrupt and has been cleared. */
function load(
  store: EventStore,
  stateStore: StateStore,
  options: Pick<EngineOptions, "docs" | "onError" | "rows" | "resident">,
): Promise<Result<Cached | undefined, StoreFailure | StateCorrupt>> {
  const { docs, onError } = options;
  if (options.rows === "on-demand") return loadOnDemand(stateStore, options);
  return Result.gen(async function* () {
    /**
     * Whether the log can still answer for everything, which is what "rebuild it from the log"
     * quietly assumes.
     *
     * Compaction deletes events once the state that stood for them was persisted, so a log with a
     * floor above zero **is not** a complete history: replaying it rebuilds whatever sits above
     * the floor and silently drops the rest. Refusing is the only honest answer — the rows are on
     * a peer, and `rejoin` is how this device gets them.
     */
    const floors = yield* Result.await(store.compactedBelow());
    const partial = floors.synced.size > 0 || floors.local.size > 0;
    /**
     * **An absent state store is checked too, and this used to return before it was.**
     *
     * The corrupt path below has always asked; the empty one went straight to a full replay. For
     * most of this system's life those were the same thing, because an empty state store meant a
     * database nobody had written yet and a fresh log has no floor. It stops being the same thing
     * the moment the state store can be *discarded* — a schema change that opens a new state file
     * (RFC-0022), an operator clearing a cache — and then the difference is a device that rebuilds
     * two thirds of its rows and reports itself healthy.
     *
     * A floor a snapshot install left in the log is not refused: the log still holds every event
     * it was sent, so the rebuild is whole above that floor, and the engine names what lies under
     * it (`rebuiltBelow`) for the mesh to raise and fetch again (gaps U33).
     */
    if (yield* Result.await(stateStore.isEmpty())) {
      if (partial)
        return Result.err(
          new StateCorrupt({
            message:
              "there is no folded state and the log is compacted below what would rebuild it — rejoin from a peer",
          }),
        );
      return Result.ok(undefined);
    }
    // a lineage cell another rule wrote is not this rule's state: it is refused, never read as a
    // root, and the state is rebuilt from the log like any other state that cannot be read.
    // Only tables with a doc column are walked: the state cache decodes a row when it is first
    // read, and a table with no lineage cell stays undecoded until a fold writes it
    const cursors = await stateStore.loadCursors();
    const loaded = Result.all([await stateStore.loadAll(), cursors]).andThen(([state, coverage]) =>
      (docs === undefined
        ? Result.ok([])
        : parseLineageCells(keyedRecords(docTables(state, docs)), docs)
      ).map(() => ({ state, coverage })),
    );
    if (loaded.isOk()) {
      // a state whose install came before the log kept the floor too: the log takes it now
      const floor = loaded.value.coverage.floor;
      if (floor !== undefined) yield* Result.await(store.recordInstalled(floor));
      return Result.ok(loaded.value);
    }
    if (loaded.error._tag === "StoreFailure") return Result.err(loaded.error);
    if (loaded.error._tag === "LineageCellRefused") onError?.(loaded.error);
    if (partial) {
      return Result.err(
        new StateCorrupt({
          message: `${loaded.error.message}; the log is compacted below it — rejoin from a peer`,
        }),
      );
    }
    /**
     * **Rows a snapshot install brought have no events behind them** (D46's floor, persisted with
     * the cursors and in the log), so the log rebuilds the state without them (gaps U22, U33). The
     * floor goes into the log first when only the cursors carried it, so the engine still names
     * what the rebuild lacks (`rebuiltBelow`) and the device does not report itself whole.
     */
    const unheld = cursors.isOk() ? (cursors.value.floor ?? new Map()) : new Map();
    if (unheld.size > 0) yield* Result.await(store.recordInstalled(unheld));
    yield* Result.await(stateStore.clear());
    return Result.ok(undefined);
  });
}
