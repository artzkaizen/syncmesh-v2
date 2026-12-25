import type {
  Engine,
  EventStore,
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

import { NotTaken, missingRows, readsRow, ruleOn, touchesWithheld } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";

import type { BlankLog } from "./blank-log.js";
import type { CarrierLog } from "./carrier-log.js";
import type { Outcome } from "./room-slice.js";
import type { WaitingStore } from "./waiting-store.js";

import { createClash } from "./clash.js";
import { createAnswers } from "./room-answers.js";
import { createBlanker, insertedRows } from "./room-blanker.js";
import { createReferences } from "./room-references.js";
import { type Arriving, failedLater, granted, notTaken, noteBrought } from "./room-settling.js";

export type { Arriving } from "./room-settling.js";
import { eventRoom } from "./server-log.js";

/** What judging a server's arriving writes needs beside its engine. */
export interface JudgeDeps {
  readonly engine: Pick<
    Engine,
    "receiveJudged" | "state" | "read" | "row" | "deletedAt" | "rowPartition" | "log"
  >;
  readonly waiting: WaitingStore;
  readonly blanks: BlankLog;
  /** The log the engine writes: what it holds of the events a write refers to. */
  readonly events: Pick<EventStore, "has" | "holding">;
  /** Which seat brought which write of another author: who is owed its answer. */
  readonly carriers: Pick<CarrierLog, "note" | "owed">;
  /** The key holder's own key: what its answers and its blanks are signed with. */
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  readonly answers: Hub<LogAnswer>;
  /** Told when a write began to wait in a room: its author's run moved for readers elsewhere. */
  readonly waits: (author: SyncEvent["peerId"], room: string) => void;
  /** The partitions a device is in now; `undefined` for a device with no access record. */
  readonly access: (device: PeerId) => readonly PartitionKey[] | undefined;
  /** Every partition a device has had access to, on a server that signs all the access there is. */
  readonly stood?: ((device: PeerId) => readonly PartitionKey[]) | undefined;
  /** The log's position as it stands: at or past every entry it has stored. */
  readonly position: () => number;
  /** Hands writes that waited back to the turns, to be judged again in batches with the rest. */
  readonly requeue: (entries: readonly StoredEvent[]) => void;
  /** Told each write refused for good, whole, with the tag it was refused under. */
  readonly refusals: Hub<RefusedWrite>;
}

/** A write a server refused for good: what its author wrote, which the log keeps no longer. */
export interface RefusedWrite {
  readonly entry: StoredEvent;
  readonly tag: string;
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

const keysOf = (rows: readonly Row[]) => {
  const keys = new Map<TableName, Set<RowKey>>();
  for (const [table, key] of rows) keys.set(table, (keys.get(table) ?? new Set()).add(key));
  return keys;
};

/** Whether a write touches no row the key holder put out of use. */
const inUse =
  (engine: Pick<Engine, "state">) =>
  ({ event }: StoredEvent): boolean =>
    !touchesWithheld(engine.state().get(RESERVED.withheld), event);

/**
 * Judges a server's arriving writes and settles what becomes of each (plan/api-redesign.md, 15.1
 * parts 4 and 5): a write the engine took is answered `accepted`; one it did not take waits in
 * the database for what it lacks, or is refused for good and becomes a blank; and each answer is
 * signed and handed on once the transaction that judged it has committed.
 */
export function createJudge(deps: JudgeDeps) {
  const { engine, waiting, blanks, holder, answers } = deps;
  const references = createReferences(deps);
  const { answer, accepted, answered, derived } = createAnswers(deps);
  const blank = createBlanker(deps);
  const clash = createClash(deps, { blank, answer, freed: (taken) => again([], [taken]) });

  /** What the key holder rules on one write its engine did not take. */
  const rule = async (entry: StoredEvent, verdict: ValidationError): Promise<Ruling> => {
    const { event } = entry;
    const missing = await missingRows(engine, event);
    // a row its own author's refused write would have made is not on its way; one anybody else's
    // refused write named still may be, from the author who does hold it
    const ruledOut =
      missing.length === 0 ? new Set<string>() : await blanks.named(missing, event.peerId);
    const awaited = missing.filter(([table, key]) => !ruledOut.has(`${table}\u0000${key}`));
    // read again: one its own batch brought may have been held back or refused beside it
    const lacking = (await references.lacking([entry])).unwrapOr(undefined);
    return ruleOn(event, verdict, awaited, lacking?.get(event.id));
  };

  /** Keeps one write waiting, inside its budget, and has its author told when that is news. */
  const hold = async (
    { entry, from }: Arriving,
    ruling: Extract<Ruling, { kind: "waiting" }>,
    batch: Settling,
    verdict?: ValidationError,
  ): Promise<Outcome> => {
    const { event } = entry;
    const span = [event.seqNum, event.seqNum] as const;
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
        ...(verdict !== undefined && { verdict }),
        waiting: !mine,
        message: `the server did not take this write: ${verdict?.message ?? "an event it refers to has not arrived"}`,
      }),
    );
  };

  /** Settles one write the engine did not take: it waits, or it is refused for good. */
  const settle = async (
    { entry, from }: Arriving,
    first: ValidationError,
    batch: Settling,
  ): Promise<Outcome> => {
    const { event } = entry;
    let verdict = first;
    let ruling = await rule(entry, verdict);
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
      ruling = await rule(entry, verdict);
    }
    if (ruling.kind === "refused") {
      batch.refused.push([entry, ruling.tag]);
      const fault = await references.fault(event);
      const why = fault === undefined ? verdict.message : `${verdict.message}; ${fault}`;
      return notTaken(event, why, { verdict });
    }
    return hold({ entry, from }, ruling, batch, verdict);
  };

  /** One event the database will not take must not fail the events queued beside it. */
  const apart = async (items: readonly Arriving[], failure: StoreFailure): Promise<Outcome[]> => {
    const [only] = items;
    if (only !== undefined && items.length === 1) return [await clash(only, failure)];
    const each: Outcome[] = [];
    for (const item of items) each.push(...(await judge([item])));
    return each;
  };

  const judge = async (items: readonly Arriving[]): Promise<readonly Outcome[]> => {
    // a blank is the key holder's to issue: one signed by anybody else never reaches the engine
    const forged = (event: SyncEvent) =>
      event.blank !== undefined && event.blank.signer !== holder.peerId;
    const judged = items.flatMap(({ entry }) => (forged(entry.event) ? [] : [entry]));
    // one to a row that is out of use waits for nothing: what would clear it is gone, or held aside
    const lacking = await references.lacking(judged.filter(inUse(engine)));
    const taken = await lacking.match({
      err: (failure) => Promise.resolve(Result.err(failure)),
      ok: (lacks) => engine.receiveJudged(judged.filter(({ event }) => !lacks.has(event.id))),
    });
    if (taken.isErr()) return apart(items, taken.error);
    const stored = new Set(taken.value.stored);
    const verdicts = new Map(taken.value.refused.map(({ event, reason }) => [event.id, reason]));
    const batch: Settling = { said: [], refused: [], settled: [], landed: [] };
    const outcomes: Outcome[] = [];
    for (const item of items) {
      const { event } = item.entry;
      const verdict = verdicts.get(event.id);
      const events = lacking.unwrapOr(undefined)?.get(event.id);
      if (forged(event)) outcomes.push(notTaken(event, "a blank is not a device's to sign"));
      else if (events !== undefined)
        outcomes.push(await hold(item, { kind: "waiting", tag: "row-not-arrived", events }, batch));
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
    for (const [entry, tag] of blanked) deps.refusals.emit({ entry, tag });
    await again(batch.landed, blanked);
    return outcomes;
  };

  /**
   * Hands back to the turns the writes a batch may have unblocked: the ones that waited for
   * rows or events and now wait for none, and an author's own writes that waited for a row its refused
   * insert would have made. A write still waiting for another row is left where it is.
   */
  const again = async (
    landed: readonly SyncEvent[],
    blanked: readonly (readonly [StoredEvent, string, StoredEvent])[],
  ): Promise<void> => {
    const rows = landed.flatMap((event) =>
      event.changes.map(({ table, key }): Row => [table, key]),
    );
    // an event counts as arrived whichever way it was settled: a blank stands where it would
    const arrived = [...landed, ...blanked.map(([{ event }]) => event)];
    const due = [...(await waiting.landed(keysOf(rows), arrived)).unwrapOr([])];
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

  return { judge, answered, failed, owed, interrupted: references.interrupted };
}
