import type { Cursors, Engine, StoreFailure } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type {
  AnswerStore,
  OperationRow,
  OperationStore,
  ReceiptRow,
  RefusalRow,
  VouchRow,
} from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { CustodyReceipt, RefusalReceipt } from "@syncmesh/wire";

import { corrections } from "@syncmesh/engine";
import { parseEventId } from "@syncmesh/kernel";

import type { Answered } from "./answered.js";
import type { HandleExtras } from "./handles.js";
import type { OperationRef } from "./operation-refs.js";

import { createAnswered } from "./answered.js";
import { operationRefs } from "./operation-refs.js";

export type { OperationRecord, OperationRef, RefSource } from "./operation-refs.js";
export { operationRefs } from "./operation-refs.js";

/**
 * The durable side of a write's journey (book ch. 10): the record was written inside the
 * commit by the writer; this half turns acknowledged cursors into receipt rows and reads the
 * ledger back — after restart too, which is the point.
 */
export interface OperationsView {
  readonly get: (id: string) => OperationRef;
  readonly byEvent: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<Result<OperationRow | undefined, StoreFailure>>;
  /**
   * Every write of this device **nobody has told it they hold**, oldest first — the reading that
   * gates a destructive action (D27), and the honest words for it.
   *
   * Not "unsaved": the write is durable here the moment it commits. Not "unaccepted" either — a
   * peer holding an event is delivery and not approval. And a write some peer quarantined stays
   * here for good, because a parked event holds that peer's cursor below it and its
   * acknowledgement never rises to cover the refused write. So a screen built on this says
   * *nobody has this yet*, never *syncing…*, which would be a spinner that cannot stop — unless
   * the row carries `refusals` (D32), when it can say the stronger true thing: *peer 3f2a… refused
   * this (GrantStale)*, or for `unknown-table`/`unknown-kind`, *3f2a… is on an older build and
   * cannot read this yet* — never "refused". A `refused` row with the verdict `TableDropped` is
   * the opposite case (D31): *3f2a… is on a newer build that dropped this table*, and upgrading
   * this device is the remedy. Learned over a direct link and through a relay room alike: the
   * room hands a refusal, as it hands a receipt, to the author it names (U17).
   */
  readonly unsettled: () => Promise<Result<readonly OperationRow[], StoreFailure>>;
  /**
   * Who holds the event, and since when. Delivery, never approval.
   *
   * A holder here has **claimed** custody in its cursors, not signed for it: the signed path
   * exists (`transport/src/custody.ts`) and reaches nothing yet, so a row is a peer's word.
   * Enough to report; not yet enough to license an eviction — see D28.
   */
  readonly receipts: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<Result<readonly ReceiptRow[], StoreFailure>>;
  /**
   * Every write of this device **nobody has signed for**, oldest first (D28) — the reading that
   * may gate something destructive, and the only one that may.
   *
   * `unsettled` above is the weaker tier: a peer said in its cursors that it holds this. This one
   * is the stronger: a peer put its name and its storage lineage to holding it, and a peer that
   * rebuilt its store since is no longer counted.
   */
  readonly soleCustody: () => Promise<Result<readonly OperationRow[], StoreFailure>>;
  /** Who signed for the event, out of which store, and when. */
  readonly vouches: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<Result<readonly VouchRow[], StoreFailure>>;
  /**
   * Which peers parked the event and signed for saying so, and why (D32) — information, never a
   * gate. Weigh by refuser, never by count: three older builds saying `unknown-table` is one fact.
   * A refuser that later signs custody of the event is no longer here.
   */
  readonly refusals: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<Result<readonly RefusalRow[], StoreFailure>>;
  /**
   * Fires after the ledger changed — this device committed a write, a receipt landed, or a
   * correction marked a record. The local commit's notification comes with the fold rather than
   * with the insert, because the insert runs inside the write's own transaction: a listener that
   * read the ledger from there would see a row a rollback can still take away.
   */
  readonly onChange: (listener: () => void) => () => void;
  /**
   * Every write of this device the key holder refused, oldest first, each with the answer and
   * the write as it was signed, until the app dismisses it (plan/api-redesign.md, 5.7). Present
   * where this device keeps the key holder's answers.
   */
  readonly refused?: () => Promise<Result<readonly OperationRow[], StoreFailure>>;
  /** Forgets a refused write the app has dismissed: it leaves {@link OperationsView.refused}. */
  readonly dismiss?: (peer: PeerId, seq: SeqNum) => Promise<Result<void, StoreFailure>>;
}

export interface OpenedOperations {
  readonly view: OperationsView;
  /**
   * A verified custody receipt for one of this device's writes: the far side has signed for
   * holding it. Handed to the transports, which is the only place a receipt arrives.
   */
  readonly vouched: (receipt: CustodyReceipt) => void;
  /** A verified refusal of one of this device's writes (D32), handed to the transports likewise. */
  readonly refused: (refusal: RefusalReceipt) => void;
  /**
   * A holder proved which lineage of its store it speaks from now and what it holds (D28 §2): what
   * it signed out of any other, or of this device's writes above `held`, stops counting. Handed to
   * the transports likewise.
   */
  readonly relineaged: (holder: PeerId, incarnation: string, held: Cursors) => void;
  /**
   * The store a writer must be given: the caller's rows, plus the notification a local commit
   * owes its listeners. Handing the bare store to a writer instead is how a record lands that
   * nothing watching the ledger ever hears about.
   */
  readonly store: OperationStore;
  /** Tells the ledger's listeners a row reads differently, for something kept beside the ledger. */
  readonly touched: () => void;
  readonly stop: () => void;
}

export interface WiredOperations {
  /** What every handle's writer needs threaded in ({@link HandleExtras}). */
  readonly extras: HandleExtras;
  readonly view?: OperationsView;
  /**
   * Where the transports hand what arrives about this device's own writes, under the
   * `TransportContext` names. Absent for a mesh over a bare event store: nowhere to put a vouch,
   * so none is asked for.
   */
  readonly custody?: {
    readonly onReceipt: (receipt: CustodyReceipt) => void;
    readonly onRefusal: (refusal: RefusalReceipt) => void;
    readonly onLineage: (holder: PeerId, incarnation: string, held: Cursors) => void;
  };
  /** The key holder's answers to this device's writes, where it keeps them. */
  readonly answered?: Pick<Answered, "onAnswer" | "unanswered" | "carried">;
  readonly stop: () => void;
}

/** The whole ledger seam in one call: no store, no ledger — a mesh over a bare event store. */
export function wireOperations(deps: {
  readonly engine: Engine;
  readonly self: PeerId;
  readonly now: () => Temporal.Instant;
  readonly store?: OperationStore;
  /** Where the key holder's answers are kept; absent, the ledger's rows carry none. */
  readonly answers?: AnswerStore;
}): WiredOperations {
  const extras: HandleExtras = { now: deps.now };
  if (deps.store === undefined) return { extras, stop: () => undefined };
  const { engine, self, now, answers } = deps;
  const hub = { touched: (): void => undefined };
  const answered =
    answers === undefined
      ? undefined
      : createAnswered({ engine, self, store: deps.store, answers, changed: () => hub.touched() });
  const opened = openOperations({ engine, store: answered?.store ?? deps.store, self, now });
  hub.touched = opened.touched;
  Object.assign(extras, { operations: opened.store });
  return {
    extras,
    view:
      answered === undefined
        ? opened.view
        : { ...opened.view, refused: answered.refused, dismiss: answered.dismiss },
    custody: {
      onReceipt: opened.vouched,
      onRefusal: opened.refused,
      onLineage: opened.relineaged,
    },
    ...(answered !== undefined && { answered }),
    stop: () => {
      answered?.stop();
      opened.stop();
    },
  };
}

/**
 * Watches acknowledgements and turns each one into durable receipts: when a peer's cursors
 * cover more of this device's events, every newly covered operation gets a receipt row —
 * idempotently, so replays and restarts cannot double-count.
 *
 * It also owns the writer's store ({@link OpenedOperations.store}), because a write this device
 * commits is a ledger change like any other and has to reach `onChange` the same way. Watching
 * folds alone cannot stand in for that: most folds write no record at all, and a listener told
 * about every one of them learns nothing about the ledger.
 */
export function openOperations(deps: {
  readonly engine: Engine;
  readonly store: OperationStore;
  readonly self: PeerId;
  readonly now: () => Temporal.Instant;
}): OpenedOperations {
  const { engine, store, self, now } = deps;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of listeners) listener();
  };

  /**
   * A record written inside a commit whose listeners have not heard about it yet. The writer
   * inserts it inside the engine's transaction, and the engine's fold notification is the first
   * moment after that transaction is real — so the record is counted here and announced there,
   * once per commit however many listeners are watching.
   */
  let unannounced = 0;
  const recording: OperationStore = {
    ...store,
    record: async (op) => {
      const written = await store.record(op);
      if (written.isOk()) unannounced += 1;
      return written;
    },
  };
  /** A ledger write that failed is evidence, not silence: said on the engine's log. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a cause is whatever the store returned or threw
  const unrecorded = (message: string, cause: unknown): void =>
    engine.log.warn("mesh.custody.unrecorded", message, { cause });

  /** The commits recorded since the last fold, cleared as they are announced. */
  const announce = (): void => {
    if (unannounced === 0) return;
    unannounced = 0;
    changed();
  };

  const settle = (): void => {
    for (const [holder, cursors] of engine.acks()) {
      const through = cursors.get(self);
      if (through === undefined) continue;
      void store.acknowledge(holder, self, through, now().epochMilliseconds).then((written) => {
        // a failed receipt is evidence, not silence: the next acknowledgement retries it anyway
        if (written.isErr()) unrecorded(`a receipt for ${holder} was not recorded`, written.error);
        else changed();
      });
    }
  };

  /**
   * Vouches and refusals touch the same rows — a vouch deletes the refusals it covers — so they
   * are written one after another, in arrival order: an async driver must not land a refusal
   * between a vouch's delete and its insert.
   */
  let custodyWrites = Promise.resolve();
  const inOrder = (write: () => Promise<void>): void => {
    // a write that throws is logged and does not stop the ones queued behind it
    custodyWrites = custodyWrites
      .then(write)
      .catch((cause: unknown) => unrecorded("a custody ledger write failed", cause));
  };

  /**
   * One arriving vouch, made durable.
   *
   * The transport has already verified the signature and already dropped anything that was not
   * about this device's own log, so what reaches here is a fact about our writes: this holder,
   * out of this store, has these. `vouch` forgets the holder's older lineage before it records
   * the new one, which is how a peer that rebuilt stops counting for what it lost.
   */
  const vouched = (receipt: CustodyReceipt): void => {
    inOrder(() =>
      store
        .vouch(
          receipt.holder,
          receipt.author,
          receipt.throughSeq,
          receipt.incarnation,
          receipt.issuedAt.epochMilliseconds,
        )
        .then((written) => {
          // evidence, not silence: a holder signs again only when its run moves or this device
          // sits down again (U38), so a lost row stays lost until then
          if (written.isErr())
            unrecorded(`a vouch from ${receipt.holder} was not recorded`, written.error);
          else changed();
        }),
    );
  };

  /**
   * One arriving refusal, made durable (D32). Verified and filtered to this device's own writes by
   * the transport; nothing here acts on it beyond the ledger row a screen reads.
   */
  const refused = (refusal: RefusalReceipt): void => {
    inOrder(() =>
      store
        .refuse(
          refusal.refuser,
          refusal.author,
          refusal.seq,
          { reason: refusal.reason, verdict: refusal.verdict },
          refusal.issuedAt.epochMilliseconds,
        )
        .then((written) => {
          // evidence, not silence: the refuser says it again once per seating while it is parked
          // (D32, U38), so a lost row comes back when this device next sits down
          if (written.isErr())
            unrecorded(`a refusal from ${refusal.refuser} was not recorded`, written.error);
          else changed();
        }),
    );
  };

  /**
   * A holder's proven lineage, made durable: its vouches out of any other, and those for this
   * device's writes above what it holds now, are forgotten, in arrival order with the vouches
   * themselves, so a receipt that came after the `hello` is kept.
   */
  const relineaged = (holder: PeerId, incarnation: string, held: Cursors): void => {
    inOrder(() =>
      store.retireLineages(holder, incarnation, self, held.get(self)).then((written) => {
        // evidence, not silence: the holder's stale vouches keep counting until it next signs
        if (written.isErr()) unrecorded(`the lineage of ${holder} was not recorded`, written.error);
        else changed();
      }),
    );
  };

  /**
   * A folded `_corrections` row naming one of this device's writes marks its record superseded.
   * An engine that loads rows on demand is the key holder's own: nobody overrules what it wrote,
   * and it does not hold the table to walk.
   */
  const overruled = (): void => {
    if (engine["~rows"] !== undefined) return;
    for (const row of corrections(engine)) {
      if (!row.event.startsWith(`${self}-`)) continue;
      const parsed = parseEventId(row.event);
      if (parsed.isErr()) continue;
      // `by` is the `_corrections` row's own id — the record a UI opens for the full story
      const by = `${row.event}:${row.table}:${row.key}`;
      void store
        .correct(parsed.value.peerId, parsed.value.seqNum, by, row.reason)
        .then((marked) => {
          if (marked.isErr()) unrecorded("a correction was not marked on its write", marked.error);
          else changed();
        });
    }
  };

  settle(); // the acks a previous session already held, before any new one arrives
  overruled(); // and the corrections that folded while this ledger was closed
  const offAck = engine.onAcknowledge(settle);
  const offFold = engine.onFoldBatch((batch) => {
    for (const table of batch.writeTables)
      if (String(table) === "_corrections") {
        overruled();
        break;
      }
    announce();
  });
  const off = (): void => {
    offAck();
    offFold();
  };
  const onChange = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const openRef = operationRefs({
    get: store.get,
    vouches: store.vouches,
    onChange,
    unread: (message, cause) => engine.log.warn("mesh.operation.unread", message, { cause }),
  });

  return {
    store: recording,
    touched: changed,
    vouched,
    refused,
    relineaged,
    view: {
      get: openRef,
      byEvent: (peer, seq) => store.byEvent(peer, seq),
      unsettled: () => store.unsettled(),
      soleCustody: () => store.soleCustody(),
      receipts: (peer, seq) => store.receipts(peer, seq),
      vouches: (peer, seq) => store.vouches(peer, seq),
      refusals: (peer, seq) => store.refusals(peer, seq),
      onChange,
    },
    stop: () => {
      off();
      listeners.clear();
    },
  };
}
