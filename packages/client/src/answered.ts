import type { Engine, EngineOptions, StoreFailure, StoredEvent } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type {
  AnswerStore,
  CarriedAnswerStore,
  OperationRow,
  OperationStore,
  SqlDriver,
} from "@syncmesh/storage";
import type { CarriedAnswers } from "@syncmesh/transport";
import type { Answer } from "@syncmesh/wire";

import { parseSeqNum } from "@syncmesh/kernel";
import { Result, omitUndefined } from "@syncmesh/result";
import { answerStore, operationStore } from "@syncmesh/storage";
import { encodeEventCore } from "@syncmesh/wire";

/**
 * A device's writes with what the key holder answered to each
 * (plan/api-redesign.md, 15.1 part 4): the ledger's rows carry the answer, a refused write is
 * kept as it was signed when its blank displaces it, and the writes still unanswered can be
 * offered again.
 */
export interface Answered {
  /** The ledger, each row with the answer kept for its write. */
  readonly store: OperationStore;
  /** A verified answer of the key holder's to one of this device's own writes. */
  readonly onAnswer: (answer: Answer) => void;
  /** This device's own writes with no answer for good, as the log holds them. */
  readonly unanswered: () => Promise<readonly StoredEvent[]>;
  /** Every write of the ledger the key holder refused, oldest first, until it is dismissed. */
  readonly refused: () => ReturnType<OperationStore["unsettled"]>;
  /** Forgets a refused write the app has dismissed. */
  readonly dismiss: (peer: PeerId, seq: SeqNum) => Promise<Result<void, StoreFailure>>;
  /** Forgets what one write wrote and was made with, and keeps the answer to it. */
  readonly forget: (peer: PeerId, seq: SeqNum) => Promise<Result<void, StoreFailure>>;
  /** Where the answers this device carries for others are kept across a restart. */
  readonly carried: CarriedAnswers;
  readonly stop: () => void;
}

export interface AnsweredDeps {
  readonly engine: Pick<Engine, "onDisplaced" | "eventsSince" | "coverage" | "log">;
  readonly self: PeerId;
  readonly store: OperationStore;
  readonly answers: AnswerStore;
  /** Whether somebody other than this device answers its writes; no input is kept where nobody does. */
  readonly answeredByAnother: boolean;
  /** Tells the ledger's listeners that a row reads differently. */
  readonly changed: () => void;
}

/**
 * A device's record of the answers it carries for others, as its links write and read it: a
 * failure to keep or read one is logged and costs the carrying across a restart, nothing else.
 */
const carriedRecord = (
  store: CarriedAnswerStore,
  log: Pick<Engine["log"], "warn">,
): CarriedAnswers => ({
  keep: (answer, wire) =>
    void store.keep(answer, wire).then((kept) => {
      if (kept.isErr())
        log.warn("mesh.custody.unrecorded", "a carried answer was not kept", {
          cause: kept.error,
        });
    }),
  all: async () => {
    const read = await store.all();
    if (read.isErr())
      log.warn("mesh.custody.unrecorded", "the carried answers could not be read", {
        cause: read.error,
      });
    return read.unwrapOr([]);
  },
});

export function createAnswered(deps: AnsweredDeps): Answered {
  const { engine, self, store, answers, changed } = deps;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a cause is whatever the store returned or threw
  const unkept = (message: string, cause: unknown): void =>
    engine.log.warn("mesh.custody.unrecorded", message, { cause });

  const withAnswer = async (row: OperationRow): Promise<OperationRow> => {
    const answer = (await answers.get(row.peer, row.seq)).unwrapOr(undefined);
    if (answer === undefined) return row;
    if (answer.verdict !== "refused") return { ...row, answer };
    const refused = (await answers.refused(row.peer, row.seq)).unwrapOr(undefined);
    const input = (await answers.input(row.peer, row.seq)).unwrapOr(undefined);
    return { ...row, answer, ...omitUndefined({ refused, input }) };
  };
  const each = async (
    rows: ReturnType<OperationStore["unsettled"]>,
  ): ReturnType<OperationStore["unsettled"]> => {
    const read = await rows;
    if (read.isErr()) return read;
    return Result.ok(await Promise.all(read.value.map(withAnswer)));
  };
  const one = async (row: ReturnType<OperationStore["get"]>): ReturnType<OperationStore["get"]> => {
    const read = await row;
    if (read.isErr() || read.value === undefined) return read;
    return Result.ok(await withAnswer(read.value));
  };

  // a write a blank displaced is kept as it was signed: its rows are in no log from here on
  const offDisplaced = engine.onDisplaced((entries) => {
    for (const { event, core } of entries) {
      if (event.peerId !== self) continue;
      void answers
        .keepRefused(event.peerId, event.seqNum, core ?? encodeEventCore(event))
        .then((kept) => {
          if (kept.isErr()) unkept("a refused write was not kept for its list", kept.error);
          else changed();
        });
    }
  });

  return {
    store: {
      ...store,
      record: ({ input, ...op }) =>
        store.record({ ...op, ...(deps.answeredByAnother && omitUndefined({ input })) }),
      get: (id) => one(store.get(id)),
      byEvent: (peer, seq) => one(store.byEvent(peer, seq)),
      unsettled: () => each(store.unsettled()),
      // a write the key holder accepted is in its database: this device is not its only holder
      soleCustody: async () =>
        (await each(store.soleCustody())).map((rows) =>
          rows.filter((row) => row.answer?.verdict !== "accepted"),
        ),
    },
    onAnswer: (answer) => {
      void answers.keep(answer).then((kept) => {
        if (kept.isErr()) unkept("the key holder's answer was not recorded", kept.error);
        else if (kept.value) changed();
      });
    },
    // read from the log and the answers, never from the ledger: a write made with no operation
    // row is owed its answer as much as one with (15.1 T6: a server killed between its commit
    // and its answer left such writes stored and unanswered for good)
    unanswered: async () => {
      const head = engine.coverage().synced.get(self) ?? 0;
      const runs = (await answers.settledRuns(self)).unwrapOr([]);
      let first = 1;
      for (const [from, through] of runs) if (from <= first) first = Math.max(first, through + 1);
      if (first > head) return [];
      // every author at its cursor but this device, which is read from its first open write
      const cursors = new Map(engine.coverage().synced);
      const below = parseSeqNum(first - 1);
      if (below.isOk()) cursors.set(self, below.value);
      else cursors.delete(self);
      const covered = (seq: number) =>
        runs.some(([from, through]) => from <= seq && seq <= through);
      const held = await engine.eventsSince(cursors);
      // a blank stands where a refused write was: that write has had its answer
      return held
        .unwrapOr([])
        .filter(
          ({ event }) =>
            event.peerId === self && event.blank === undefined && !covered(event.seqNum),
        );
    },
    refused: async () => {
      const listed = await answers.allRefused();
      if (listed.isErr()) return Result.err(listed.error);
      const rows: OperationRow[] = [];
      for (const [peer, seq] of listed.value) {
        const row = await one(store.byEvent(peer, seq));
        if (row.isErr()) return Result.err(row.error);
        if (row.value !== undefined) rows.push(row.value);
      }
      return Result.ok(rows);
    },
    dismiss: (peer, seq) =>
      answers.dismiss(peer, seq).then((done) => {
        if (done.isOk()) changed();
        return done;
      }),
    forget: (peer, seq) => answers.forget(peer, seq),
    carried: carriedRecord(answers.carried, engine.log),
    stop: offDisplaced,
  };
}

/**
 * Opens a device's write ledger and, beside it in the log's file, the key holder's answers to
 * its writes and the ones it carries for other devices.
 *
 * @param beforeWrite Run before each write of either: over opened stores, their `beforeWrite`.
 */
export const openLedger = (driver: SqlDriver, beforeWrite: (() => Promise<void>) | undefined) =>
  Result.gen(async function* () {
    const options = omitUndefined({ beforeWrite });
    const operations = yield* Result.await(operationStore(driver, options));
    const answers = yield* Result.await(answerStore(driver, options));
    return Result.ok({ operations, answers });
  });

/** Open the ledger on the journalled connection and protect pending writes during compaction. */
export function deviceLedger(
  driver: SqlDriver | undefined,
  beforeWrite: (() => Promise<void>) | undefined,
  settings: EngineOptions,
) {
  return Result.gen(async function* () {
    if (driver === undefined) return Result.ok(undefined);
    const ledger = yield* Result.await(openLedger(driver, beforeWrite));
    const { keyHolder, peerId } = settings;
    if (keyHolder !== undefined && keyHolder !== peerId)
      Object.assign(settings, {
        firstUnanswered: (through: SeqNum) =>
          ledger.answers.firstUnanswered(peerId, keyHolder, through),
      });
    return Result.ok(ledger);
  });
}
