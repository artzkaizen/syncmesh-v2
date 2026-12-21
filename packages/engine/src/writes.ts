import type { Change, Hlc, HlcClock, PeerId, SchemaVersion, SeqNum, State } from "@syncmesh/kernel";
import type { Procedure, SyncEvent } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import { Result, omitUndefined } from "@syncmesh/result";

import type { CaptureSettings, CapturedWrite, MutateCaptured } from "./captured-write.js";
import type { Committing } from "./committing.js";
import type { AtomicStores, Engine, FoldBatch, FoldSource, MutateOptions } from "./engine.js";
import type { MutateError, ValidationError } from "./errors.js";
import type { FoldPath, PersistInto } from "./fold.js";
import type { Hub } from "./listeners.js";
import type { OnDemandRows } from "./on-demand.js";
import type { OwnPosition } from "./own-position.js";
import type { Admitted } from "./receive.js";
import type { StoredEvent, StoreFailure } from "./store.js";
import type { TelemetryEvent } from "./telemetry.js";
import type { Undo } from "./undo.js";
import type { ProbeEvent, StateLookup, Validator } from "./validate.js";

import { buildEvent, nextSeq, replacesAt } from "./build-event.js";
import { Declined, captureAround } from "./captured-write.js";
import { createCommitting } from "./committing.js";
import { EmptyMutation } from "./errors.js";
import { withDerivedKeys } from "./fold.js";
import { readKeys } from "./on-demand.js";
import { adoptOwnPosition, createOwnFloor, pastFloor } from "./own-position.js";
import { asStoreFailure, createReceivePath } from "./receive.js";
import { reportCommits, timed } from "./telemetry.js";
import { record } from "./tx.js";
import { rowsBefore } from "./undo.js";

const nothingChanged = (procedure: Procedure) =>
  new EmptyMutation({ procedure, message: `${procedure} changed nothing` });

export type { CaptureSettings, CapturedWrite, MutateCaptured } from "./captured-write.js";

/** A write admitted and stamped, ready to be numbered inside its transaction. */
interface Prepared {
  readonly procedure: Procedure;
  readonly changes: readonly Change[];
  readonly options: MutateOptions;
  readonly image: Undo["before"];
  readonly hlc: Hlc;
}

/** The verdict a probe gets before a local write is numbered; `undefined` when nothing validates. */
const probeVerdict = (
  validate: Validator | undefined,
  probe: ProbeEvent,
  before: StateLookup,
): Result<void, ValidationError> | undefined => validate?.validate(probe, before);

const probeEvent = (
  peerId: PeerId,
  changes: ProbeEvent["changes"],
  options: MutateOptions,
): ProbeEvent => {
  const probe: ProbeEvent =
    options.local === true ? { peerId, changes, local: true } : { peerId, changes };
  return options.partition === undefined ? probe : { ...probe, partition: options.partition };
};

export interface OwnPositionApi {
  /**
   * Takes on a room's position for this device's own author — its `hello` cursors — so nothing is
   * ever numbered at or below it again (RFC 0024 G7). A key that outlives its log would otherwise
   * number writes the room already holds, and every peer drops those as duplicates without a
   * word. Says whether this log's own writes were caught in that range ({@link OwnPosition}).
   */
  readonly adoptOwnPosition: (room: SeqNum) => Promise<Result<OwnPosition, StoreFailure>>;
}

/** {@link Engine} members the write path adds beside `mutate` and `receiveBatch`. */
export interface WritePathApi extends OwnPositionApi {
  /**
   * `mutate` for a write made by statements: `capture` runs first inside the write's transaction
   * and hands back what they changed (D20), so those rows, the event, its operation record and
   * the state commit land together; a refusal rolls the statements back with the rest.
   */
  readonly mutateCaptured: MutateCaptured;
}

export interface WriteDeps {
  readonly peerId: PeerId;
  /** Stamped on each event this device writes (D31); absent, none is. */
  readonly schemaVersion: SchemaVersion | undefined;
  readonly clock: HlcClock;
  readonly validate?: Validator | undefined;
  readonly before: StateLookup;
  readonly undoDepth: number;
  /** How long after a replace its lineage counts as settled (`DocEngineOptions.lineageSettleAfter`). */
  readonly settleAfter: Temporal.Duration;
  readonly undo: Undo[];
  readonly atomically: <T>(fn: (scoped: AtomicStores) => Promise<T>) => Promise<T>;
  /** Whether `atomically` is one transaction over the engine's stores (`EngineOptions.atomic`). */
  readonly atomic: boolean;
  readonly getState: () => State;
  readonly fold: (entries: readonly StoredEvent[], source: FoldSource) => FoldBatch;
  readonly persist: (batch: FoldBatch, into: PersistInto) => Promise<void>;
  /** Tells the fold's listeners; `folded` are the remote events the batch made durable. */
  readonly notify: (batch: FoldBatch, folded?: readonly StoredEvent[]) => void;
  readonly derive: FoldPath["derive"];
  readonly outbound: Hub<SyncEvent>;
  readonly telemetry: Hub<TelemetryEvent>;
  readonly admitEntries: (
    entries: readonly StoredEvent[],
  ) => Promise<Result<Admitted, StoreFailure>>;
  /** Signs an own event as it is written (`EngineOptions.sign`); absent, it is stored unsigned. */
  readonly sign?: ((event: SyncEvent) => Result<StoredEvent, ValidationError>) | undefined;
  /** Every batch of synced events a transaction made durable, own or received, after it commits. */
  readonly stored: Hub<readonly StoredEvent[]>;
  /** The rows held in memory, on an engine that loads the rest on demand (`EngineOptions.rows`). */
  readonly rows?: OnDemandRows | undefined;
  /** Takes events back out of the coverage: their transaction did not commit. */
  readonly unfold: (entries: readonly StoredEvent[]) => void;
}

/**
 * The entry an own event is stored as: with its core and signature where the engine signs as it
 * writes, bare otherwise. A signer's refusal is thrown as a {@link Declined}, so the transaction
 * around the write rolls back and the refusal is the write's error.
 */
const signedEntry = (sign: WriteDeps["sign"], event: SyncEvent): StoredEvent => {
  if (sign === undefined) return { event };
  const signed = sign(event);
  if (signed.isErr()) throw new Declined(signed.error);
  return signed.value;
};

/** What a write that did not commit failed with: the signer's refusal, or the store's failure. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a cause is whatever the transaction threw
const declinedOrFailed = (cause: unknown): MutateError =>
  // SAFETY: the only Declined a plain write's commit throws carries the signer's ValidationError
  cause instanceof Declined ? (cause.error as MutateError) : asStoreFailure(cause);

/** How many events a transaction made durable: one write, a captured write if it made one, a batch. */
const oneEvent = () => 1;
const builtCount = (outcome: { readonly built: unknown }) => (outcome.built === undefined ? 0 : 1);

/**
 * The paths a write takes into the engine — its own `mutate` and `mutateCaptured`, a peer's
 * `receiveBatch` — with one shape: append and state commit inside `atomically`, the fold
 * notification after it.
 */
export function createWritePath(deps: WriteDeps) {
  const {
    peerId,
    clock,
    validate,
    before,
    undoDepth,
    undo,
    atomic,
    getState,
    fold,
    persist,
    notify,
    derive,
    telemetry,
  } = deps;
  const durably = reportCommits(deps.atomically, telemetry);
  // own sequences known to exist outside this log (G7): numbering never goes at or below it
  const ownFloor = createOwnFloor();
  const { rows } = deps;
  const tx = createCommitting({ durably, rows, unfold: deps.unfold });
  const { committing, withRows } = tx;

  /** Refuses an empty or invalid write, and stamps one that passes; nothing is numbered yet. */
  const prepare = (
    procedure: Procedure,
    changes: readonly Change[],
    options: MutateOptions,
    duration: Temporal.Duration,
  ): Result<Prepared, MutateError> => {
    if (changes.length === 0) {
      return Result.err(nothingChanged(procedure));
    }
    const verdict = probeVerdict(validate, probeEvent(peerId, changes, options), before);
    if (verdict !== undefined && verdict.isErr()) return Result.err(verdict.error);
    const image = undoDepth > 0 ? rowsBefore(getState(), changes) : [];
    const hlc = clock.tick(options.after);
    telemetry.emit({ type: "engine.mutate", sizes: { changes: changes.length }, duration });
    return Result.ok({ procedure, changes, options, image, hlc });
  };

  /** Numbers, appends, records and folds a prepared write inside the transaction `scoped` is in. */
  const commit = async (scoped: AtomicStores, prepared: Prepared, noted: Committing) => {
    const { procedure, changes, options: mutateOptions, hlc } = prepared;
    const scope = mutateOptions.local === true ? "local" : "synced";
    const last = (await scoped.events.lastSeq(peerId, scope)).unwrap();
    // after the log and after anything a room said it holds of ours: a number reused is a write
    // every peer drops as a duplicate, silently (G7). Local writes never travel, so their run is
    // this log's alone
    const floor = scope === "synced" ? ownFloor.get() : 0;
    const event = buildEvent(
      deps,
      procedure,
      hlc,
      nextSeq(pastFloor(last, floor)),
      changes,
      mutateOptions,
      replacesAt(getState, deps.settleAfter, hlc),
    );
    mutateOptions.beforeAppend?.();
    // inside the transaction and before the append: a write that cannot be signed stores nothing
    const entry = signedEntry(deps.sign, event);
    (await scoped.events.append(entry)).unwrap();
    /**
     * **The ledger row belongs to the durable half, so it lands with the event.**
     *
     * It used to be written after `persist`, which was harmless while one transaction covered
     * both — and is not, the moment the log and the derived state can commit separately
     * (RFC-0022). A tear there left a write that happened with no record that it had been
     * started, which is the one thing the record exists to prevent: its `id` is minted *before*
     * the commit so an interrupted caller can find it.
     */
    await mutateOptions.record?.(event);
    const derived = mutateOptions.derived ?? [];
    noted.note([entry]);
    const folded = fold([entry], "local");
    await persist(folded, scoped);
    await derive(derived, scoped);
    return { event, entry, folded: withDerivedKeys(folded, derived) };
  };

  /** After the transaction: listeners, the undo stack, and the outbound hub, in that order. */
  const publish = (
    built: { readonly event: SyncEvent; readonly entry: StoredEvent; readonly folded: FoldBatch },
    image: Undo["before"],
  ) => {
    notify(built.folded);
    if (built.event.local !== true) deps.stored.emit([built.entry]);
    if (undoDepth > 0) {
      undo.push({ event: built.event, before: image });
      if (undo.length > undoDepth) undo.shift();
    }
    if (built.event.local !== true) deps.outbound.emit(built.event);
  };

  const mutate: Engine["mutate"] = (procedure: Procedure, fn, mutateOptions = {}) => {
    // rows on demand: the write is judged inside its transaction, against rows read there
    if (rows !== undefined)
      return mutateCaptured(() =>
        Promise.resolve(Result.ok({ procedure, changes: record(fn), options: mutateOptions })),
      );
    return Result.gen(async function* () {
      const [changes, duration] = timed(() => record(fn));
      const prepared = yield* prepare(procedure, changes, mutateOptions, duration);
      const built = yield* Result.await(
        Result.tryPromise({
          try: () => committing((scoped, noted) => commit(scoped, prepared, noted), oneEvent),
          catch: declinedOrFailed,
        }),
      );
      publish(built, prepared.image);
      return Result.ok(built.event);
    });
  };

  /**
   * The capture, judged and stamped: `undefined` for statements that changed no synced row, which
   * are no event and still commit — a write to a table nothing syncs is the app's own business.
   * A refusal is thrown as a {@link Declined}, so the transaction around it rolls back.
   */
  const captureInside = async <E>(capture: () => Promise<Result<CapturedWrite, E>>) => {
    const [captured, duration] = await timed(capture);
    if (captured.isErr()) throw new Declined(captured.error);
    const { procedure, changes, options = {} } = captured.value;
    if (changes.length === 0) return { procedure, prepared: undefined };
    const prepared = prepare(procedure, changes, options, duration);
    if (prepared.isErr()) throw new Declined(prepared.error);
    return { procedure, prepared: prepared.value };
  };

  /**
   * A captured write inside the engine's own transaction: judged, numbered, stored and folded
   * there. With rows on demand, the rows it touches are read once the statements have said which.
   */
  const captureAtomic = <E>(capture: () => Promise<Result<CapturedWrite, E>>) =>
    committing(async (scoped, noted) => {
      const [captured, duration] = await timed(capture);
      if (captured.isErr()) throw new Declined(captured.error);
      const { procedure, changes, options = {} } = captured.value;
      if (changes.length === 0) return { procedure, built: undefined };
      const touched = () =>
        readKeys([omitUndefined({ peerId, changes, partition: options.partition })]);
      return withRows(scoped, touched, async () => {
        const judge = () => prepare(procedure, changes, options, duration);
        const judged =
          rows === undefined ? judge() : await rows.read(judge, { from: scoped.state });
        if (judged.isErr()) throw new Declined(judged.error);
        const prepared = judged.value;
        return { procedure, built: { ...(await commit(scoped, prepared, noted)), prepared } };
      });
    }, builtCount);

  const mutateCaptured: MutateCaptured = <E>(
    capture: () => Promise<Result<CapturedWrite, E>>,
    settings: CaptureSettings = {},
  ) => {
    const around = captureAround(atomic, settings);
    return Result.gen(async function* () {
      const written = yield* Result.await(
        Result.tryPromise({
          try: async () => {
            if (atomic || around === undefined) return captureAtomic(capture);
            // no transaction spans the engine's stores here, so the statements commit in
            // `around` first and the event after them, each store on its own (`EngineOptions.atomic`)
            const { procedure, prepared } = await around(() => captureInside(capture));
            if (prepared === undefined) return { procedure, built: undefined };
            const built = await committing(
              (scoped, noted) => commit(scoped, prepared, noted),
              oneEvent,
            );
            return { procedure, built: { ...built, prepared } };
          },
          catch: (cause) =>
            // SAFETY: a Declined is thrown above with the capture's own error or a MutateError
            cause instanceof Declined ? (cause.error as E | MutateError) : asStoreFailure(cause),
        }),
      );
      if (written.built === undefined) return Result.err(nothingChanged(written.procedure));
      publish(written.built, written.built.prepared.image);
      return Result.ok(written.built.event);
    });
  };

  const adoptOwn: OwnPositionApi["adoptOwnPosition"] = (room) =>
    deps.atomically((scoped) => adoptOwnPosition(scoped.events, peerId, ownFloor, room));

  const received = createReceivePath({ ...deps, ...tx, ownFloor, rows });

  return { mutate, mutateCaptured, ...received, adoptOwnPosition: adoptOwn };
}
