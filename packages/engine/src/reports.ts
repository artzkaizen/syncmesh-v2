import type { EventId, KeyedRecord, LineageCellRefused, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";

import type { ValidationError } from "./errors.js";
import type { Unsubscribe } from "./listeners.js";
import type { OnDemandRows } from "./on-demand.js";
import type { StoreFailure, StoredEvent } from "./store.js";

export interface ReceiveReport {
  readonly folded: number;
  /** Unsigned own events, duplicates within the batch, and events already stored. */
  readonly skipped: number;
  /** Refused by validation; parked in the quarantine with the verdict, and never folded. */
  readonly quarantined: number;
}

/** A {@link ReceiveReport} with what became of each event, for a caller that answers per event. */
export interface JudgedReport extends ReceiveReport {
  /**
   * The events this call made durable, in the order they were stored: the batch's own, and any
   * parked earlier that this batch's rows cleared.
   */
  readonly stored: readonly EventId[];
  /** The events of this call that are parked as it returns, each with the verdict it was refused under. */
  readonly refused: readonly Quarantined[];
}

export const counted = (
  report: Result<JudgedReport, StoreFailure>,
): Result<ReceiveReport, StoreFailure> =>
  report.map(({ folded, skipped, quarantined }) => ({ folded, skipped, quarantined }));

export interface Quarantined {
  readonly event: SyncEvent;
  readonly reason: ValidationError;
}

/** What an engine answers per event, for whoever keeps a log through it (a server's rooms). */
export interface JudgedApi {
  /**
   * `Engine.receiveBatch`, answering what became of each event: stored, or parked and under
   * which verdict. An event in neither list was already held.
   */
  readonly receiveJudged: (
    entries: readonly StoredEvent[],
  ) => Promise<Result<JudgedReport, StoreFailure>>;
  /**
   * Fires once per transaction that made synced events durable, after it commits, with the
   * entries as the log holds them: this engine's own writes, a received batch, and events parked
   * earlier that new rows cleared. Never for `local` ones.
   */
  readonly onStored: (listener: (entries: readonly StoredEvent[]) => void) => Unsubscribe;
  /**
   * Fires with the events a blank displaced from this engine's log
   * (plan/api-redesign.md, 15.0 part 3), after the transaction that took them out has committed:
   * the last moment anything holds what they wrote.
   */
  readonly onDisplaced: (listener: (entries: readonly StoredEvent[]) => void) => Unsubscribe;
  /**
   * The blanks this engine's log holds in place of one author's writes: what a device hands that
   * author when they meet, since the author holds its own write and is never offered its blank.
   */
  readonly blanksBy: (author: PeerId) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /**
   * Every blank this engine's log holds: what a device offers a peer whose position is at or
   * past one, since the peer may hold the write the blank rules out and no exchange of
   * positions would ever offer it the blank (plan/api-redesign.md, 15.0 part 3).
   */
  readonly blanksHeld: () => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /**
   * Joins the key holder's records for the rows a blank named (plan/api-redesign.md, 15.0 part
   * 3): the rows as they stand without the ruled-out write. For the key holder's records alone:
   * where this engine could not rebuild a value itself, they replace it. A caller has checked
   * they came with a blank whose signature is the key holder's and name only its rows.
   */
  readonly takeBlankRows: (
    rows: readonly KeyedRecord[],
  ) => Promise<Result<void, LineageCellRefused | StoreFailure>>;
  /**
   * Engine surface. Folds events the log already holds and the state does not cover, in one
   * transaction: what `openEngine` does with the log's tail on an engine that loads rows on
   * demand. Absent on an engine that holds every row, which folds its tail as it is built.
   */
  readonly "~replay"?: (entries: readonly StoredEvent[]) => Promise<Result<void, StoreFailure>>;
  /** Engine surface. The rows held in memory, on an engine that loads the rest on demand. */
  readonly "~rows"?: Pick<OnDemandRows, "misses" | "held">;
}
