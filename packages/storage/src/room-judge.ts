import type {
  Engine,
  Hub,
  LogAnswer,
  Ruling,
  StoreFailure,
  StoredEvent,
  ValidationError,
} from "@syncmesh/engine";
import type { EventId, PartitionKey, PeerId, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { NotTaken, missingRows, readsRow, ruleOn } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { issueBlank } from "@syncmesh/wire";

import type { BlankLog } from "./blank-log.js";
import type { CarrierLog } from "./carrier-log.js";
import type { Outcome } from "./room-slice.js";
import type { WaitingStore } from "./waiting-store.js";

import { createAnswers } from "./room-answers.js";
import { type Arriving, failedLater, granted, notTaken, noteBrought } from "./room-settling.js";

export type { Arriving } from "./room-settling.js";
import { eventRoom } from "./server-log.js";

/** What judging a server's arriving writes needs beside its engine. */
export interface JudgeDeps {
  readonly engine: Pick<
    Engine,
    "receiveJudged" | "read" | "row" | "deletedAt" | "rowPartition" | "log"
  >;
  readonly waiting: WaitingStore;
  readonly blanks: BlankLog;
  /** Which seat brought which write of another author: who is owed its answer. */
  readonly carriers: Pick<CarrierLog, "note" | "owed">;
  /** The key holder's own key: what its answers and its blanks are signed with. */
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  readonly answers: Hub<LogAnswer>;
  /** Told when a write began to wait in a room: its author's run moved for readers elsewhere. */
  readonly waits: (author: SyncEvent["peerId"], room: string) => void;
  /** The partitions a device's access names; `undefined` for a device with no access record. */
  readonly access: (device: PeerId) => readonly PartitionKey[] | undefined;
  /** The log's position as it stands: at or past every entry it has stored. */
  readonly position: () => number;
  /** Hands writes that waited back to the turns, to be judged again in batches with the rest. */
  readonly requeue: (entries: readonly StoredEvent[]) => void;
}

type Row = readonly [TableName, RowKey];

/** What one batch has to say and do once it is judged. */
interface Settling {
  readonly said: LogAnswer[];
  readonly refused: (readonly [StoredEvent, string])[];
  readonly settled: EventId[];
  /** The events stored on a second look, beside the ones the batch's own judging stored. */
  readonly landed: SyncEvent[];
}

/** The rows a write inserts: what its blank says are not on their way from its author. */
const insertedRows = (event: SyncEvent): Row[] =>
  event.changes.flatMap((change) => (change.kind === "insert" ? [[change.table, change.key]] : []));

const keysOf = (rows: readonly Row[]) => {
  const keys = new Map<TableName, Set<RowKey>>();
  for (const [table, key] of rows) keys.set(table, (keys.get(table) ?? new Set()).add(key));
  return keys;
};

/**
 * Judges a server's arriving writes and settles what becomes of each (plan/api-redesign.md, 15.1
 * parts 4 and 5): a write the engine took is answered `accepted`; one it did not take waits in
 * the database for what it lacks, or is refused for good and becomes a blank; and each answer is
 * signed and handed on once the transaction that judged it has committed.
 */
export function createJudge(deps: JudgeDeps) {
  const { engine, waiting, blanks, holder, answers } = deps;
  const { answer, accepted, answered, derived } = createAnswers(deps);

  /** What the key holder rules on one write its engine did not take. */
  const rule = async (event: SyncEvent, verdict: ValidationError): Promise<Ruling> => {
    const missing = await missingRows(engine, event);
    // a row its own author's refused write would have made is not on its way; one anybody else's
    // refused write named still may be, from the author who does hold it
    const ruledOut =
      missing.length === 0 ? new Set<string>() : await blanks.named(missing, event.peerId);
    const awaited = missing.filter(([table, key]) => !ruledOut.has(`${table}\u0000${key}`));
    return ruleOn(event, verdict, awaited);
  };

  /**
   * Stores the blanks of writes refused for good, each in its write's place, and then records
   * them. Answers the writes whose blank the log now holds: a refusal is said only for those.
   */
  const blank = async (
    refused: readonly (readonly [StoredEvent, string])[],
  ): Promise<readonly (readonly [StoredEvent, string, StoredEvent])[]> => {
    if (refused.length === 0) return [];
    const signed = refused.map(([entry, tag]) => {
      // over the bytes its author signed: what every other holder of the write has too
      const ruling = { reason: "refused", tag } as const;
      const { event, core, sig } = issueBlank(holder, entry.event, ruling, entry.core);
      return [entry, tag, { event, core, sig }] as const;
    });
    const stored = await engine.receiveJudged(signed.map(([, , made]) => made));
    if (stored.isErr()) {
      engine.log.warn("storage.notice", "a refused write could not be blanked", {
        cause: stored.error,
      });
      return [];
    }
    const recorded = await blanks.record(
      signed.map(([entry, , made]) => ({ blank: made, inserted: insertedRows(entry.event) })),
      deps.position(),
    );
    if (recorded.isErr())
      engine.log.warn("storage.notice", "a blank was stored and could not be recorded", {
        cause: recorded.error,
      });
    return signed;
  };

  /** Settles one write the engine did not take: it waits, or it is refused for good. */
  const settle = async (
    { entry, from }: Arriving,
    first: ValidationError,
    batch: Settling,
  ): Promise<Outcome> => {
    const { event } = entry;
    let verdict = first;
    let ruling = await rule(event, verdict);
    if (ruling.kind === "refused" && readsRow(verdict)) {
      // the verdict read a row, and a row may have landed since it was reached: a write of the
      // server's own takes no turn. Refused for good only on a second look with the row in hand
      const again = await engine.receiveJudged([entry]);
      if (again.isErr()) return Result.err(again.error);
      if (again.value.stored.includes(event.id)) {
        batch.settled.push(event.id);
        batch.landed.push(event);
        return Result.ok("stored");
      }
      verdict = again.value.refused.find((one) => one.event.id === event.id)?.reason ?? verdict;
      ruling = await rule(event, verdict);
    }
    const span = [event.seqNum, event.seqNum] as const;
    if (ruling.kind === "refused") {
      batch.refused.push([entry, ruling.tag]);
      return notTaken(event, verdict.message, { verdict });
    }
    const room = eventRoom(event.partition);
    const charged = {
      seat: from?.seat,
      granted: granted(event, from, deps.access),
      now: deps.now(),
    };
    const kept = await waiting.keep(entry, ruling, room, charged);
    if (kept.isErr()) return Result.err(kept.error);
    const { dropped, news } = kept.value;
    const mine = dropped.some((d) => d.author === event.peerId && d.seq === event.seqNum);
    // said once for each thing it waits for: a write judged again and still waiting for the
    // same is not answered again
    if (!mine && news) batch.said.push(answer(event, span, "waiting", ruling.tag));
    if (!mine) deps.waits(event.peerId, room);
    for (const { author, seq, room: at } of dropped)
      batch.said.push(answer({ peerId: author, room: at }, [seq, seq], "later"));
    return Result.err(
      new NotTaken({
        id: event.id,
        verdict,
        waiting: !mine,
        message: `the server did not take this write: ${verdict.message}`,
      }),
    );
  };

  const judge = async (items: readonly Arriving[]): Promise<readonly Outcome[]> => {
    // a blank is the key holder's to issue: one signed by anybody else never reaches the engine
    const forged = (event: SyncEvent) =>
      event.blank !== undefined && event.blank.signer !== holder.peerId;
    const judged = items.filter(({ entry }) => !forged(entry.event));
    const taken = await engine.receiveJudged(judged.map(({ entry }) => entry));
    if (taken.isErr()) {
      if (items.length === 1) return [Result.err(taken.error)];
      // one event the database will not take must not fail the events queued beside it
      const each: Outcome[] = [];
      for (const item of items) each.push(...(await judge([item])));
      return each;
    }
    const stored = new Set(taken.value.stored);
    const verdicts = new Map(taken.value.refused.map(({ event, reason }) => [event.id, reason]));
    const batch: Settling = { said: [], refused: [], settled: [], landed: [] };
    const outcomes: Outcome[] = [];
    for (const item of items) {
      const { event } = item.entry;
      const verdict = verdicts.get(event.id);
      if (forged(event)) outcomes.push(notTaken(event, "a blank is not a device's to sign"));
      else if (stored.has(event.id)) {
        batch.settled.push(event.id);
        batch.landed.push(event);
        outcomes.push(Result.ok("stored"));
      } else if (verdict === undefined) {
        // the log held it before: a write still listed as waiting is one a stop interrupted
        if (waiting.has(event.id)) batch.settled.push(event.id);
        outcomes.push(Result.ok("held"));
      } else outcomes.push(await settle(item, verdict, batch));
    }
    // before any answer is said: a carrier that is gone by then is told when it is next seated
    await noteBrought(deps.carriers, engine.log, items);
    const blanked = await blank(batch.refused);
    for (const [{ event }, tag] of blanked) {
      batch.settled.push(event.id);
      batch.said.push(answer(event, [event.seqNum, event.seqNum], "refused", tag));
    }
    const forgotten = await waiting.settle(batch.settled);
    if (forgotten.isErr())
      engine.log.warn("storage.notice", "a settled write is still listed as waiting", {
        cause: forgotten.error,
      });
    for (const one of [...accepted(batch.landed), ...batch.said]) answers.emit(one);
    await again(batch.landed, blanked);
    return outcomes;
  };

  /**
   * Hands back to the turns the writes a batch may have unblocked: the ones that waited for
   * rows and now wait for none, and an author's own writes that waited for a row its refused
   * insert would have made. A write still waiting for another row is left where it is.
   */
  const again = async (
    landed: readonly SyncEvent[],
    blanked: readonly (readonly [StoredEvent, string, StoredEvent])[],
  ): Promise<void> => {
    const rows = landed.flatMap((event) =>
      event.changes.map(({ table, key }): Row => [table, key]),
    );
    const due = [...(await waiting.landed(keysOf(rows))).unwrapOr([])];
    for (const [{ event }] of blanked) {
      const made = insertedRows(event);
      if (made.length > 0)
        due.push(...(await waiting.ruledOut(keysOf(made), event.peerId)).unwrapOr([]));
    }
    if (due.length > 0) deps.requeue(due);
  };

  const failed = (entry: StoredEvent, failure: StoreFailure): Outcome =>
    failedLater(entry, failure, { log: engine.log, answers, answer });

  /** The answers a seat is owed for the writes it brought for others, as the log holds them now. */
  const owed = async (carrier: PeerId): Promise<readonly LogAnswer[]> =>
    derived((await deps.carriers.owed(carrier)).unwrapOr([]));

  return { judge, answered, failed, owed };
}
