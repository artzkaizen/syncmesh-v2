import type {
  Engine,
  Hub,
  LogAnswer,
  Ruling,
  StoredEvent,
  ValidationError,
} from "@syncmesh/engine";
import type { EventId, RowKey, SeqNum, SyncEvent, TableName } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { AnswerVerdict, Identity } from "@syncmesh/wire";

import { NotTaken, missingRows, ruleOn } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { issueAnswer, issueBlank } from "@syncmesh/wire";

import type { BlankLog } from "./blank-log.js";
import type { Outcome } from "./room-slice.js";
import type { WaitingStore } from "./waiting-store.js";

import { eventRoom } from "./server-log.js";

/** What judging a server's arriving writes needs beside its engine. */
export interface JudgeDeps {
  readonly engine: Pick<
    Engine,
    "receiveJudged" | "read" | "row" | "deletedAt" | "rowPartition" | "log"
  >;
  readonly waiting: WaitingStore;
  readonly blanks: BlankLog;
  /** The key holder's own key: what its answers and its blanks are signed with. */
  readonly holder: Identity;
  readonly now: () => Temporal.Instant;
  readonly answers: Hub<LogAnswer>;
  /** Told when a write began to wait in a room: its author's run moved for readers elsewhere. */
  readonly waits: (author: SyncEvent["peerId"], room: string) => void;
}

type Row = readonly [TableName, RowKey];

/** What one batch has to say and do once it is judged. */
interface Settling {
  readonly said: LogAnswer[];
  readonly refused: (readonly [StoredEvent, string])[];
  readonly settled: EventId[];
}

/** One author's sequences as the fewest runs that cover them. */
const runs = (seqs: readonly SeqNum[]): readonly (readonly [SeqNum, SeqNum])[] => {
  const out: [SeqNum, SeqNum][] = [];
  for (const seq of [...seqs].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last !== undefined && seq === last[1] + 1) last[1] = seq;
    else out.push([seq, seq]);
  }
  return out;
};

/**
 * Judges a server's arriving writes and settles what becomes of each (plan/api-redesign.md, 15.1
 * parts 4 and 5): a write the engine took is answered `accepted`; one it did not take waits in
 * the database for what it lacks, or is refused for good and becomes a blank; and each answer is
 * signed and handed on once the transaction that judged it has committed.
 */
export function createJudge(deps: JudgeDeps) {
  const { engine, waiting, blanks, holder, now, answers } = deps;

  const answer = (
    event: Pick<SyncEvent, "peerId" | "partition">,
    span: readonly [SeqNum, SeqNum],
    verdict: AnswerVerdict,
    tag?: string,
    blank?: StoredEvent,
  ): LogAnswer => ({
    author: event.peerId,
    seq: span[0],
    through: span[1],
    room: eventRoom(event.partition),
    wire: issueAnswer(holder, {
      author: event.peerId,
      seq: span[0],
      through: span[1],
      verdict,
      ...(tag !== undefined && { tag }),
      now: now(),
    }),
    ...(blank !== undefined && { blank }),
  });

  /** One answer per run of each author's accepted writes in each room. */
  const accepted = (events: readonly SyncEvent[]): LogAnswer[] => {
    const byAuthor = new Map<string, SyncEvent[]>();
    for (const event of events) {
      const key = `${event.peerId}\u0000${eventRoom(event.partition)}`;
      byAuthor.set(key, [...(byAuthor.get(key) ?? []), event]);
    }
    return [...byAuthor.values()].flatMap((own) => {
      const [first] = own;
      if (first === undefined) return [];
      return runs(own.map((event) => event.seqNum)).map((span) => answer(first, span, "accepted"));
    });
  };

  /** What the key holder rules on one write its engine did not take. */
  const rule = async (event: SyncEvent, verdict: ValidationError): Promise<Ruling> => {
    const missing = await missingRows(engine, event);
    // a row a blank names is not on its way: the write that would have made it was refused
    const ruledOut = missing.length === 0 ? new Set<string>() : await blanks.named(missing);
    const awaited = missing.filter(([table, key]) => !ruledOut.has(`${table}\u0000${key}`));
    return ruleOn(event, verdict, awaited);
  };

  /** Stores the blanks of writes refused for good, each in its write's place. */
  const blank = async (refused: readonly (readonly [StoredEvent, string])[]): Promise<Row[]> => {
    if (refused.length === 0) return [];
    const signed = refused.map(([{ event }, tag]) =>
      issueBlank(holder, event, { reason: "refused", tag }),
    );
    const recorded = await blanks.record(signed);
    const stored = recorded.isErr() ? recorded : await engine.receiveJudged(signed);
    if (stored.isErr()) {
      engine.log.warn("storage.notice", "a refused write could not be blanked", {
        cause: stored.error,
      });
      return [];
    }
    return signed.flatMap(({ event }) => [...(event.blank?.touched ?? [])]);
  };

  /** Settles one write the engine did not take: it waits, or it is refused for good. */
  const settle = async (
    entry: StoredEvent,
    verdict: ValidationError,
    batch: Settling,
  ): Promise<Outcome> => {
    const { event } = entry;
    const ruling = await rule(event, verdict);
    const span = [event.seqNum, event.seqNum] as const;
    if (ruling.kind === "refused") {
      batch.refused.push([entry, ruling.tag]);
      batch.settled.push(event.id);
      batch.said.push(answer(event, span, "refused", ruling.tag));
    } else {
      const room = eventRoom(event.partition);
      const kept = await waiting.keep(entry, ruling, room);
      if (kept.isErr()) return Result.err(kept.error);
      const mine = kept.value.some((d) => d.author === event.peerId && d.seq === event.seqNum);
      if (!mine) batch.said.push(answer(event, span, "waiting", ruling.tag));
      deps.waits(event.peerId, room);
      for (const { author, seq } of kept.value)
        batch.said.push(answer({ ...event, peerId: author }, [seq, seq], "later"));
    }
    return Result.err(
      new NotTaken({
        id: event.id,
        verdict,
        message: `the server did not take this write: ${verdict.message}`,
      }),
    );
  };

  const judge = async (entries: readonly StoredEvent[]): Promise<readonly Outcome[]> => {
    const taken = await engine.receiveJudged(entries);
    if (taken.isErr()) {
      if (entries.length === 1) return [Result.err(taken.error)];
      // one event the database will not take must not fail the events queued beside it
      const each: Outcome[] = [];
      for (const entry of entries) each.push(...(await judge([entry])));
      return each;
    }
    const stored = new Set(taken.value.stored);
    const verdicts = new Map(taken.value.refused.map(({ event, reason }) => [event.id, reason]));
    const batch: Settling = { said: [], refused: [], settled: [] };
    const outcomes: Outcome[] = [];
    for (const entry of entries) {
      const { event } = entry;
      const verdict = verdicts.get(event.id);
      if (stored.has(event.id)) batch.settled.push(event.id);
      if (stored.has(event.id) || verdict === undefined)
        outcomes.push(Result.ok(stored.has(event.id) ? "stored" : "held"));
      else outcomes.push(await settle(entry, verdict, batch));
    }
    const { said, refused, settled } = batch;
    const blanked = await blank(refused);
    const forgotten = await waiting.settle(settled);
    if (forgotten.isErr())
      engine.log.warn("storage.notice", "a settled write is still listed as waiting", {
        cause: forgotten.error,
      });
    const landed = entries.flatMap(({ event }) => (stored.has(event.id) ? [event] : []));
    for (const one of [...accepted(landed), ...said]) answers.emit(one);
    await again(landed, blanked);
    return outcomes;
  };

  /** Judges again the writes that waited for rows a batch brought, or ruled out. */
  const again = async (landed: readonly SyncEvent[], blanked: readonly Row[]): Promise<void> => {
    const keys = new Map<TableName, Set<RowKey>>();
    const add = ([table, key]: Row) =>
      void keys.set(table, (keys.get(table) ?? new Set()).add(key));
    for (const event of landed) for (const { table, key } of event.changes) add([table, key]);
    for (const row of blanked) add(row);
    if (keys.size === 0) return;
    const due = await waiting.forRows(keys);
    if (due.isOk() && due.value.length > 0) await judge(due.value);
  };

  /** The answer to a write judged before, for a sender that offers it again. */
  const answered = async (event: SyncEvent): Promise<LogAnswer> => {
    const span = [event.seqNum, event.seqNum] as const;
    const ruled = await blanks.read(event.peerId, event.seqNum);
    if (ruled === undefined) return answer(event, span, "accepted");
    return answer(event, span, "refused", ruled.tag, ruled.entry);
  };

  return { judge, answered };
}
