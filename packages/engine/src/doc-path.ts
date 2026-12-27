import type {
  AdapterId,
  DocBlobRef,
  DocColumns,
  LineageId,
  MergeSpec,
  PeerId,
  SeqNum,
  State,
} from "@syncmesh/kernel";

import { getRecord, docLineage, withDocColumns } from "@syncmesh/kernel";
import { Result, panic } from "@syncmesh/result";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { bytesEqual } from "@syncmesh/wire";

import type { DocEditorApi } from "./doc-editor.js";
import type {
  DocAddress,
  DocCover,
  DocHead,
  DocLogEntry,
  DocSnapshot,
  DocStore,
} from "./doc-log.js";
import type { AtomicStores } from "./engine.js";
import type { FoldPath } from "./fold.js";
import type { DerivedRow, WriteKeys } from "./state-store.js";
import type { EventStore } from "./store.js";
import type { Coverage, Cursors } from "./sync.js";
import type { Undo } from "./undo.js";

import { coversTail, writeDerived, type DerivedFrom } from "./doc-derived.js";
import { createMemoryDocStore } from "./doc-log-memory.js";
import { DocCoverStale, docRow, readHead } from "./doc-log.js";
import { readLineageLog, readTail } from "./doc-read.js";
import { StoreFailure, orThrow } from "./store.js";

/** How an engine is told about documents. */
export interface DocEngineOptions {
  /**
   * The mesh's document columns (RFC-0023 §4.1). Their cells join by the lineage rule on every
   * path that joins a record — fold, repair, snapshot — and not by whatever `merge` defaults to.
   */
  readonly docs?: DocColumns;
  /**
   * The adapters this engine can materialise, by id. Absent or empty is the `adapter-missing`
   * mode every relay and not-yet-upgraded device runs: it folds, keeps and forwards doc changes
   * exactly as a device with the adapter does, and only labels them differently.
   */
  readonly docAdapters?: ReadonlySet<AdapterId>;
  /** Where the doc log and heads live; absent, an in-memory one. */
  readonly docStore?: DocStore;
  /**
   * How long after a `replace()` its lineage counts as settled (gaps U21): a genesis this engine
   * writes names, as its anchor, the deepest lineage on the walk replaced at least this long
   * before it, and every genesis stamped at or below that one leaves the lineage cell on every
   * peer. A device that held an older `replace()` unsent for longer finds it off the walk, as
   * RFC-0015 §2a treats a peer forgotten after `forgetPeersAfter`. Default 30 days; anything
   * shorter than {@link MIN_LINEAGE_SETTLE_AFTER} is taken as that, since every peer trusts the
   * anchor a misconfigured one writes.
   */
  readonly lineageSettleAfter?: Temporal.Duration;
}

/** {@link DocEngineOptions.lineageSettleAfter}'s default. */
export const DEFAULT_LINEAGE_SETTLE_AFTER = Temporal.Duration.from({ days: 30 });

/** The shortest {@link DocEngineOptions.lineageSettleAfter} an engine runs with. */
export const MIN_LINEAGE_SETTLE_AFTER = Temporal.Duration.from({ hours: 1 });

/**
 * The settle window an engine runs with: the one given, the default, and never below the floor.
 * Weeks, months and years are measured as {@link durationMs} measures them.
 */
export const settleWindow = (given: Temporal.Duration | undefined): Temporal.Duration => {
  const window = given ?? DEFAULT_LINEAGE_SETTLE_AFTER;
  return durationMs(window) < durationMs(MIN_LINEAGE_SETTLE_AFTER)
    ? MIN_LINEAGE_SETTLE_AFTER
    : window;
};

/** A tail entry with what it carries: its bytes inline, or the blob that holds them. */
export type TailUpdate =
  | { readonly entry: DocLogEntry; readonly bytes: Uint8Array; readonly blob?: never }
  | { readonly entry: DocLogEntry; readonly blob: DocBlobRef; readonly bytes?: never };

/**
 * What a document is opened from (RFC-0023 §4.3): its winning lineage, the snapshot persisted on
 * it, and every update on it the snapshot does not hold, by author, sequence and index.
 */
export interface DocTail {
  readonly lineage?: LineageId;
  readonly head?: DocHead;
  /** Absent when none was persisted, or the one persisted is of a lineage that no longer wins. */
  readonly snapshot?: DocSnapshot;
  readonly updates: readonly TailUpdate[];
}

/**
 * One lineage of a document as this device holds it (RFC-0023 §5.3): what a version that lost is
 * rebuilt from — the snapshot, then the updates — and how much of it is past rebuilding here.
 */
export interface LineageLog {
  /** The snapshot this device holds, when it is of this lineage. */
  readonly snapshot?: DocSnapshot;
  /** Every update of the lineage the snapshot does not hold, whatever its state, in the log's order. */
  readonly updates: readonly TailUpdate[];
  /**
   * Parts of the lineage this device cannot read back: updates whose events compaction took after
   * its snapshot was replaced, a genesis never received, or a root history an installed snapshot
   * adopted without events. Anything above 0 is a partial version. Not an exact count: a genesis an
   * anchor trimmed whose event compaction also took is counted twice, once each way.
   */
  readonly lost: number;
}

/** What an engine answers about its documents. */
export interface DocApi extends DocEditorApi {
  /**
   * Whether the schema declares any document column. A snapshot carries rows and not the doc
   * snapshots behind them, so state taken from a peer below its floor cannot stand in for the doc
   * updates that floor removed (D46).
   */
  readonly hasDocColumns: () => boolean;
  /** Every doc-log entry this engine holds (RFC-0023 §6.2). */
  readonly docLog: () => Promise<Result<readonly DocLogEntry[], StoreFailure>>;
  /** One document's doc-log entries, every lineage and state. */
  readonly docEntries: (doc: DocAddress) => Promise<Result<readonly DocLogEntry[], StoreFailure>>;
  /** Every document's head: its winning lineage and where its tail stands. */
  readonly docHeads: () => Promise<Result<readonly DocHead[], StoreFailure>>;
  /** One document's head, read by its key; `undefined` when nothing of it was ever folded. */
  readonly docHead: (doc: DocAddress) => Promise<Result<DocHead | undefined, StoreFailure>>;
  /** One document's snapshot and tail, read back from the log its events are kept in. */
  readonly docTail: (doc: DocAddress) => Promise<Result<DocTail, StoreFailure>>;
  /**
   * One lineage of the document as this device can rebuild it (RFC-0023 §5.3) — a losing
   * lineage's `orphaned` entries included: the snapshot held of it, if the one held is of it,
   * then every update of it that snapshot does not hold. Absent `lineage` is the root. An update
   * whose event compaction took is counted in {@link LineageLog.lost} once no snapshot of its
   * lineage is held — which happens to a lineage that was materialised and then lost to a replace.
   */
  readonly docLineageLog: (
    doc: DocAddress,
    lineage: LineageId | undefined,
  ) => Promise<Result<LineageLog, StoreFailure>>;
  /**
   * Commits a materialised snapshot or an installed checkpoint, in the write transaction when the
   * engine has one (RFC-0023 §6.3). The entries it covers become compactable (§8.3). The cover's
   * derived values land in the row in the same commit, and a live query reading them re-runs.
   */
  readonly coverDoc: (
    doc: DocAddress,
    cover: DocCover,
  ) => Promise<Result<void, StoreFailure | DocCoverStale>>;
  /**
   * Writes one document's derived values into its row outside any write or cover — what a
   * replica does when a remote edit, a row's late insert, a rebuild or a new derive function
   * leaves them behind the document (RFC-0023 §16.4, gaps U25). In the write transaction when the
   * engine has one, one at a time with covers, and named in a `derive` fold batch.
   *
   * Written only while `from` still describes the document: its lineage still wins and no `tail`
   * entry of it is left that the values were not computed with. `false` when it no longer does
   * and nothing was written: whatever moved it is newer, and computes its own.
   */
  readonly writeDerived: (
    row: DerivedRow,
    from: DerivedFrom,
  ) => Promise<Result<boolean, StoreFailure>>;
}

/** What the doc path reads once the engine has built it: state, coverage, the transaction. */
export interface DocBindings {
  readonly getState: () => State;
  /** This device's coverage: what it holds, and what a snapshot install adopted with no events (`floor`). */
  readonly coverage: () => Coverage;
  readonly atomically: <T>(fn: (scoped: AtomicStores) => Promise<T>) => Promise<T>;
  /** Writes a cover's derived values into the row, inside its transaction (RFC-0023 §16.4). */
  readonly derive: FoldPath["derive"];
  readonly notifyDerived: FoldPath["notifyDerived"];
  /** Writes a cover's snapshot into the row's document column, inside its transaction (§6.1). */
  readonly writeDocColumns: FoldPath["writeDocColumns"];
  /**
   * Runs `fn` with `rows` in memory, on an engine that loads rows on demand (`RowReadApi.read`):
   * a document's row is read by key, held while `fn` runs, and let go after. `fn` runs once when
   * it reads no other row. On an engine that holds every row it runs `fn` as it is.
   */
  readonly read: <T>(fn: () => T | Promise<T>, rows: WriteKeys) => Promise<T>;
}

type DocOptions = DocEngineOptions & { readonly merge?: MergeSpec | undefined };

/** What the engine threads through for documents. */
export interface DocPath {
  readonly store: DocStore;
  /** `merge` with every doc column under the lineage rule. */
  readonly merge: MergeSpec | undefined;
  readonly hasAdapter: (adapter: AdapterId) => boolean;
  /**
   * The floor this engine's own undo ring holds: the oldest revertable write that carries a doc
   * change pins its author's log below it, because undoing a document needs that action's own
   * updates back and only the log still has them (RFC-0023 §8.3).
   */
  readonly hold: () => Cursors;
  readonly api: Omit<DocApi, keyof DocEditorApi>;
  /** Hands the path what exists only after the fold path is built. Called once, at construction. */
  readonly bind: (bindings: DocBindings) => void;
  /**
   * The stores a transaction writes through, with the doc log this engine reads. A scope's own
   * doc store is taken only when the engine was given one — the same database, in the same
   * transaction; an engine keeping its doc log in memory keeps writing it there, or its reads
   * and its writes would be two different logs.
   */
  readonly within: (scoped: AtomicStores) => AtomicStores;
  /**
   * What compaction is clamped by: the doc log's uncovered entries, and {@link DocPath.hold}.
   * `docsPersist` is false for the in-memory doc log an engine keeps when given none.
   */
  readonly compaction: {
    readonly docs: DocStore;
    readonly docsPersist: boolean;
    readonly held: () => Cursors;
  };
}

export function createDocPath(
  options: DocOptions & { readonly store: EventStore },
  peerId: PeerId,
  undo: readonly Undo[],
): DocPath {
  const { docs, docAdapters, docStore = createMemoryDocStore() } = options;
  let bound: DocBindings | undefined;
  const bindings = () => bound ?? panicUnbound();
  let covering = Promise.resolve();
  /** `fn` with the document's row in memory for as long as it runs. */
  const held = <T>(doc: DocAddress, fn: () => Promise<T>) => bindings().read(fn, docRow(doc));
  const hold = (): Cursors => {
    const oldest = undo.find(
      (u) => u.event.local !== true && u.event.changes.some((c) => c.kind === "doc"),
    );
    if (oldest === undefined) return new Map();
    // SAFETY: one below a positive sequence; 0 holds the whole of this author's log
    return new Map([[peerId, (oldest.event.seqNum - 1) as SeqNum]]);
  };
  return {
    store: docStore,
    merge: docs === undefined ? options.merge : withDocColumns(options.merge, docs),
    hasAdapter: (adapter) => docAdapters?.has(adapter) === true,
    hold,
    api: {
      hasDocColumns: () => docs !== undefined && docs.size > 0,
      docLog: docStore.entries,
      docEntries: docStore.readEntries,
      docHeads: docStore.heads,
      docHead: (doc) => readHead(docStore, doc),
      docTail: (doc) =>
        bindings().read(() => readTail(options.store, docStore, bindings(), doc), docRow(doc)),
      docLineageLog: (doc, lineage) =>
        bindings().read(
          () => readLineageLog(options.store, docStore, bindings(), doc, lineage),
          docRow(doc),
        ),
      coverDoc: (doc, cover) => {
        const derived =
          cover.derived === undefined
            ? []
            : [{ table: doc.table, key: doc.key, values: cover.derived }];
        // one at a time, so no cover reads a head another is about to move
        const next = covering
          .then(() =>
            Result.tryPromise({
              try: () =>
                held(doc, () =>
                  bindings().atomically(async (scoped) => {
                    const store = scoped.docs ?? docStore;
                    const done = await coverIfCurrent(store, bindings(), doc, cover);
                    if (done.isErr()) return Result.err(done.error);
                    // the app's column holds what the head now covers (RFC-0023 §6.1)
                    const { table, key, column } = doc;
                    await bindings().writeDocColumns(
                      [{ table, key, column, bytes: cover.snapshot }],
                      scoped,
                    );
                    // a tail entry folded since the snapshot was read is newer than its values
                    const whole = orThrow(
                      await coversTail(store, doc, cover.lineage, cover.derivedIncludes),
                    );
                    const written = whole ? derived : [];
                    await bindings().derive(written, scoped);
                    return Result.ok(written);
                  }),
                ),
              // a store failure inside the transaction, rolling the cover back
              catch: (cause) =>
                cause instanceof StoreFailure
                  ? cause
                  : new StoreFailure({ message: "the cover's transaction failed", cause }),
            }),
          )
          .then((done) => {
            const covered = done.andThen((inner) => inner);
            if (covered.isOk()) bindings().notifyDerived(covered.value);
            return covered.map(() => {});
          });
        covering = next.then(settled, settled);
        return next;
      },
      writeDerived: (row, from) => {
        const next = covering.then(() =>
          held(from.doc, () => writeDerived(bindings(), docStore, row, from)),
        );
        covering = next.then(settled, settled);
        return next;
      },
    },
    bind: (next) => {
      bound = next;
    },
    within: (scoped) =>
      options.docStore !== undefined && scoped.docs !== undefined
        ? scoped
        : { ...scoped, docs: docStore },
    compaction: { docs: docStore, docsPersist: options.docStore !== undefined, held: hold },
  };
}

/**
 * Commits `cover` unless the head it was built on has moved, or its lineage no longer wins. The
 * check holds within one engine, whose covers run one at a time; a doc store shared by two
 * engines is not guarded by it.
 */
function coverIfCurrent(
  docStore: DocStore,
  { getState }: DocBindings,
  doc: DocAddress,
  cover: DocCover,
): Promise<Result<void, StoreFailure | DocCoverStale>> {
  return Result.gen(async function* () {
    const held = (yield* Result.await(readHead(docStore, doc)))?.version;
    const winner = docLineage(getRecord(getState(), doc.table, doc.key), doc.column);
    const moved =
      held === undefined || cover.base === undefined
        ? held !== cover.base
        : !bytesEqual(held, cover.base);
    if (moved || winner !== cover.lineage)
      return Result.err(
        new DocCoverStale({
          ...doc,
          message: moved
            ? "another snapshot was committed after this one was built"
            : "the snapshot is of a lineage that no longer wins",
        }),
      );
    return Result.ok(yield* Result.await(docStore.cover(doc, cover)));
  });
}

const settled = () => {};

const panicUnbound = (): never => panic("the doc path was read before the engine bound it");
