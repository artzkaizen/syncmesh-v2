import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { StoreFailure } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { AnswerRow } from "./answer-store.js";
import type { SqlDriver, SqlRow } from "./driver.js";
import type { OperationRefusal, RefusalRow } from "./operation-refusals.js";

import { driverDialect, namespaceDdl } from "./dialect.js";
import { keptInputs } from "./kept-inputs.js";
import { createRefusalReads } from "./operation-refusals.js";
import { attempt, inTransaction, turnTakingDriver } from "./sql.js";

/* oxlint-disable anti-slop/no-runtime-typeof -- decoding SQL rows *is* this file's I/O boundary: the driver hands back positional SqlValues, and the checks here are the parse that restores the row's contract */

/**
 * The write's durable record (book ch. 10): allocated before commit, written in the same
 * transaction as the event, read back after any crash — a caller looks an ambiguous outcome up
 * here instead of retrying into a duplicate. Receipts are the replication half: one row per
 * peer that holds writes of an author, saying how far. A receipt is delivery, never approval.
 */

/** Where the write stands on this device. `blocked` arrives with recovery (Phase 2). */
export type OperationOutcome = "applied" | "blocked" | "superseded";

export interface OperationRow {
  readonly id: string;
  /** The event the write became — its author and sequence. */
  readonly peer: PeerId;
  readonly seq: SeqNum;
  readonly label: string;
  readonly atMs: number;
  /** The write's own stamp, so a row can find its operation by the stamp it already carries. */
  readonly hlcMs?: number;
  readonly hlcLogical?: number;
  readonly status: OperationOutcome;
  /** Set when an authority overwrote this write's values, and why (ch. 20). */
  readonly correction?: { readonly by: string; readonly reason: string };
  /**
   * Peers that parked this write and signed for saying so (D32), absent when none has. An axis
   * beside `status`, never a state: a write can be held by three peers and refused by one.
   * Information only — nothing may gate on it, and a peer can sign one for any event it has seen.
   */
  readonly refusals?: readonly OperationRefusal[];
  /**
   * The key holder's answer to this write, where the device keeps one
   * (plan/api-redesign.md, 15.1 part 4). Read from the answers kept beside the ledger, never
   * written by this store.
   */
  readonly answer?: AnswerRow;
  /** With a refused answer: the write as its author signed it, kept when its blank displaced it. */
  readonly refused?: Uint8Array;
  /**
   * The input the write was made with, as its procedure's caller packed it. On a row read back it
   * is there for a refused write alone: one the key holder accepted needs it no more.
   */
  readonly input?: string;
}

export type { OperationRefusal, RefusalRow } from "./operation-refusals.js";

export interface ReceiptRow {
  readonly holder: PeerId;
  /** When the holder last said it holds more of this author. */
  readonly atMs: number;
}

/**
 * Signed custody: this holder put its name to holding the event, out of the store it names.
 *
 * The incarnation is what a claim cannot carry. A holder that rebuilt its database announces a
 * fresh one, and every vouch it made under the old one is void — which is the difference between
 * *still holding* and *holding again, having lost what it had*.
 */
export interface VouchRow {
  readonly holder: PeerId;
  readonly incarnation: string;
  readonly atMs: number;
}

export interface OperationStore {
  /**
   * One row for a committed write. Runs plain statements on the shared connection, so calling
   * it inside the engine's `atomic` puts the record in the same transaction as the append.
   */
  readonly record: (
    op: Omit<OperationRow, "status" | "correction" | "refusals">,
  ) => Promise<ResultType<void, StoreFailure>>;
  readonly get: (id: string) => Promise<ResultType<OperationRow | undefined, StoreFailure>>;
  readonly byEvent: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<ResultType<OperationRow | undefined, StoreFailure>>;
  /** Every operation no peer has claimed custody of yet, oldest first (D27). */
  readonly unsettled: () => Promise<ResultType<readonly OperationRow[], StoreFailure>>;
  /**
   * Receipts for every operation `holder`'s acknowledged cursor now covers — idempotent.
   *
   * A cursor, so a claim: the holder says it has these. Signing it is D28's question.
   */
  readonly acknowledge: (
    holder: PeerId,
    author: PeerId,
    throughSeq: SeqNum,
    atMs: number,
  ) => Promise<ResultType<void, StoreFailure>>;
  readonly receipts: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<ResultType<readonly ReceiptRow[], StoreFailure>>;
  /**
   * Records signed custody through `throughSeq`, and **forgets every vouch this holder made
   * under a different incarnation first**. Every refusal this holder made at or below
   * `throughSeq` is deleted with it: the positive fact retires the negative, same key (D32 §5).
   * So is every vouch of this holder for `author` above `throughSeq` signed at or before `atMs`:
   * a holder's latest receipt is its whole claim, and one that signs for less — after a purge
   * (D45) or a torn log (D39) — withdraws what it signed before. A receipt that arrives after a
   * newer one from the same holder for the same author, under the same incarnation, is not
   * written at all: it neither withdraws what the newer one signed nor puts back what the newer
   * one withdrew. One that arrives after a newer vouch of that holder under another incarnation
   * withdraws that lineage's vouches and is not written either: a rebuilt store's clock may run
   * behind the lost one's, so neither claim counts until the holder signs again. A late receipt
   * from the lost store stamped above every vouch the rebuilt one has written is taken as the
   * newer claim, since the store keeps no record of which incarnations a holder has retired.
   *
   * The order is the whole of it: a peer that lost its store and rebuilt arrives with a new
   * lineage, and the vouches it made with the store it lost have to stop counting before the new
   * ones land. Doing it the other way round leaves a peer vouching for events it no longer has.
   * The check, the deletes and the insert are one transaction where the driver offers one, so a
   * failure part way leaves the holder's earlier claim standing whole.
   */
  readonly vouch: (
    holder: PeerId,
    author: PeerId,
    throughSeq: SeqNum,
    incarnation: string,
    atMs: number,
  ) => Promise<ResultType<void, StoreFailure>>;
  readonly vouches: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<ResultType<readonly VouchRow[], StoreFailure>>;
  /**
   * Forgets every vouch `holder` made under an incarnation other than `incarnation`, and every
   * vouch it made for `author` above `held`: the holder proved it speaks from that lineage now and
   * holds `author`'s writes through `held` (a relay room's `hello`, D28 §2). What it signed out of
   * a store it lost no longer counts, though it has not signed anything out of the new one yet;
   * nor does what it signed out of a log that came back shorter under the same lineage — a
   * restored backup, a commit the disk lost. The withdrawals {@link OperationStore.vouch} makes
   * first, without a receipt to record. One transaction where the driver offers one.
   *
   * @param held - `author`'s run the holder holds; `undefined` when it holds none of it.
   */
  readonly retireLineages: (
    holder: PeerId,
    incarnation: string,
    author: PeerId,
    held: SeqNum | undefined,
  ) => Promise<ResultType<void, StoreFailure>>;
  /**
   * Records one peer's signed refusal of one of this device's writes, replacing that peer's
   * earlier verdict on it — idempotent. Skipped for a write with no record, and for one the
   * refuser has already signed custody of. `atMs` is the refusal's own `issuedAt`, the refuser's
   * clock, as a vouch's is the receipt's.
   */
  readonly refuse: (
    refuser: PeerId,
    author: PeerId,
    seq: SeqNum,
    refusal: Pick<OperationRefusal, "reason" | "verdict">,
    atMs: number,
  ) => Promise<ResultType<void, StoreFailure>>;
  /** Who refused the event, why, and when (D32). Information, never a gate. */
  readonly refusals: (
    peer: PeerId,
    seq: SeqNum,
  ) => Promise<ResultType<readonly RefusalRow[], StoreFailure>>;
  /**
   * Every write of this device **nobody has signed for**, oldest first (D28).
   *
   * The stronger of the two readings, and the only one that may gate something destructive: a
   * write absent from here is held, on disk, by a peer that put its name to holding it. A write
   * listed here may still have been claimed by somebody — see `unsettled` — and a claim is a
   * peer's word about itself.
   */
  readonly soleCustody: () => Promise<ResultType<readonly OperationRow[], StoreFailure>>;
  /** Marks the displaced write superseded and remembers why (ch. 20). */
  readonly correct: (
    peer: PeerId,
    seq: SeqNum,
    by: string,
    reason: string,
  ) => Promise<ResultType<void, StoreFailure>>;
}

const decodeOp = (row: SqlRow): ResultType<OperationRow, StoreFailure> => {
  const [id, peer, seq, label, atMs, status, correctedBy, correctedReason] = row;
  if (typeof id !== "string" || typeof peer !== "string" || typeof label !== "string")
    return Result.err(new StoreFailure({ message: "operation row does not decode" }));
  if (status !== "applied" && status !== "blocked" && status !== "superseded")
    return Result.err(new StoreFailure({ message: `unknown operation status ${String(status)}` }));
  // SAFETY: peer and seq were written from a PeerId and SeqNum by this store's own insert
  const base: OperationRow = {
    id,
    peer: peer as PeerId,
    seq: Number(seq) as SeqNum,
    label,
    atMs: Number(atMs),
    status,
  };
  if (typeof correctedBy === "string" && typeof correctedReason === "string")
    return Result.ok({ ...base, correction: { by: correctedBy, reason: correctedReason } });
  return Result.ok(base);
};

/** How {@link operationStore} writes. */
export interface OperationStoreOptions {
  /**
   * Run before each write — `record`, `acknowledge`, `vouch`, `refuse`, `correct`. The ledger
   * lives in the log's file, so over opened stores this is their `beforeWrite`: a receipt that
   * lands while the app is in the background marks the session open first (D39).
   */
  readonly beforeWrite?: () => Promise<void>;
}

/**
 * Opens (and creates, idempotently) the operation and receipt tables on this connection.
 *
 * @example
 * const operations = (await operationStore(stores.driver, { beforeWrite: stores.beforeWrite })).unwrap();
 */
export function operationStore(
  driver: SqlDriver,
  options: OperationStoreOptions = {},
): Promise<ResultType<OperationStore, StoreFailure>> {
  const sql = driverDialect(driver).operations;
  const inputs = keptInputs(driver);
  return Result.gen(async function* () {
    yield* Result.await(
      attempt("operation tables failed to open", async () => {
        for (const statement of namespaceDdl(driver.dialect ?? "sqlite"))
          await driver.run(statement);
        for (const { earlier, steps } of sql.upgrades)
          if ((await driver.all(earlier)).length > 0)
            await inTransaction(driver, async () => {
              for (const statement of steps) await driver.run(statement);
            });
        for (const statement of [...sql.ddl, inputs.ddl]) await driver.run(statement);
      }),
    );
    // every statement but `record`'s, which is made inside the write's own transaction
    const own = turnTakingDriver(driver);
    const rows = (query: string, params: readonly (string | number)[]) =>
      attempt("operation store read failed", () => own.all(query, params));
    const { beforeWrite } = options;
    /** One write, after `beforeWrite` has settled. */
    const write = (message: string, statements: () => Promise<void>) =>
      attempt(message, async () => {
        await beforeWrite?.();
        await statements();
      });
    const { refusalsAt, refused, allRefused } = createRefusalReads({
      rows,
      decodeOp,
      selectRefusals: sql.selectRefusals,
      selectAllRefusals: sql.selectAllRefusals,
    });
    const store: OperationStore = {
      record: (op) =>
        write("operation record failed", async () => {
          await driver.run(sql.insertOp, [
            op.id,
            op.peer,
            op.seq,
            op.label,
            op.atMs,
            op.hlcMs ?? 0,
            op.hlcLogical ?? 0,
            "applied",
          ]);
          if (op.input !== undefined) await inputs.keep(driver, op.peer, op.seq, op.input);
        }),
      get: (id) =>
        Result.gen(async function* () {
          const [row] = yield* Result.await(rows(sql.selectOp, [id]));
          return Result.ok(row === undefined ? undefined : yield* Result.await(refused(row)));
        }),
      byEvent: (peer, seq) =>
        Result.gen(async function* () {
          const [row] = yield* Result.await(rows(sql.selectOpByEvent, [peer, seq]));
          return Result.ok(row === undefined ? undefined : yield* Result.await(refused(row)));
        }),
      unsettled: () =>
        Result.gen(async function* () {
          const held = yield* Result.await(rows(sql.selectUnsettled, []));
          return Result.ok(yield* Result.await(allRefused(held)));
        }),
      acknowledge: (holder, author, throughSeq, atMs) =>
        write("receipt insert failed", () =>
          own.run(sql.upsertAcknowledged, [holder, atMs, author, throughSeq]),
        ),
      vouch: (holder, author, throughSeq, incarnation, atMs) =>
        // one transaction: a newer receipt landing between the check and the insert, or a failed
        // insert after the withdrawal, would otherwise leave the holder's claim half-replaced
        write("vouch insert failed", () =>
          inTransaction(driver, async () => {
            const newer = await driver.all(sql.selectNewerVouch, [
              holder,
              atMs,
              author,
              incarnation,
            ]);
            if (newer.some(([held]) => held === incarnation)) return;
            await driver.run(sql.deleteStaleVouches, [holder, incarnation]);
            // a newer vouch from another lineage: two stores' clocks give no order, so each one's
            // claim is withdrawn and neither is written until the holder signs again
            if (newer.length > 0) return;
            await driver.run(sql.deleteVouch, [holder, author]);
            await driver.run(sql.deleteCoveredRefusals, [holder, author, throughSeq]);
            await driver.run(sql.insertVouch, [holder, incarnation, atMs, author, throughSeq]);
          }),
        ),
      retireLineages: (holder, incarnation, author, held) =>
        write("vouch withdrawal failed", () =>
          inTransaction(driver, async () => {
            await driver.run(sql.deleteStaleVouches, [holder, incarnation]);
            if (held === undefined) await driver.run(sql.deleteVouch, [holder, author]);
            else await driver.run(sql.shortenVouch, [held, holder, author, held]);
          }),
        ),
      vouches: (peer, seq) =>
        Result.gen(async function* () {
          const held = yield* Result.await(rows(sql.selectVouches, [peer, seq]));
          return Result.all(
            held.map(([holder, incarnation, atMs]) => {
              if (typeof holder !== "string" || typeof incarnation !== "string")
                return Result.err(new StoreFailure({ message: "vouch row does not decode" }));
              // SAFETY: holder was written from a PeerId by vouch
              return Result.ok({ holder: holder as PeerId, incarnation, atMs: Number(atMs) });
            }),
          );
        }),
      soleCustody: () =>
        Result.gen(async function* () {
          const held = yield* Result.await(rows(sql.selectSoleCustody, []));
          return Result.ok(yield* Result.await(allRefused(held)));
        }),
      refuse: (refuser, author, seq, { reason, verdict }, atMs) =>
        write("refusal insert failed", () =>
          own.run(sql.insertRefusal, [refuser, reason, verdict, atMs, author, seq, refuser]),
        ),
      refusals: (peer, seq) => refusalsAt(peer, seq),
      receipts: (peer, seq) =>
        Result.gen(async function* () {
          const held = yield* Result.await(rows(sql.selectReceipts, [peer, seq]));
          return Result.all(
            held.map(([holder, atMs]) => {
              if (typeof holder !== "string")
                return Result.err(new StoreFailure({ message: "receipt row does not decode" }));
              // SAFETY: holder was written from a PeerId by acknowledge
              return Result.ok({ holder: holder as PeerId, atMs: Number(atMs) });
            }),
          );
        }),
      correct: (peer, seq, by, reason) =>
        write("correction mark failed", () => own.run(sql.markCorrected, [by, reason, peer, seq])),
    };
    return Result.ok(store);
  });
}
/* oxlint-enable anti-slop/no-runtime-typeof */
