import type { Ruling, StoreFailure, StoredEvent, WriteKeys } from "@syncmesh/engine";
import type { EventId, PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import { StoreFailure as Failure } from "@syncmesh/engine";
import { eventId, parsePeerId, parseSeqNum } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { SqlDriver, SqlRow } from "./driver.js";

import { decodeStoredEvent } from "./event-store.js";
import { attempt, inTransaction, onConnection } from "./sql.js";
import { waitingSql } from "./waiting-sql.js";

/**
 * What one organization may have waiting on a server (plan/api-redesign.md, 15.1 part 5). Over
 * either number, the device holding the most gives up its oldest waiting write, which is
 * answered "send again later".
 */
export interface WaitingBudget {
  readonly events: number;
  readonly bytes: number;
}

/** 10,000 events or 64 MiB for each organization. */
export const WAITING_BUDGET: WaitingBudget = { events: 10_000, bytes: 64 * 1024 * 1024 };

/** One waiting write as memory keeps it: where it is, how large, and how old. */
interface Kept {
  readonly room: string;
  readonly bytes: number;
  readonly at: number;
}

/** A waiting write dropped to keep its organization inside its budget. */
export interface Dropped {
  readonly author: PeerId;
  readonly seq: SeqNum;
  readonly room: string;
}

/** The writes a one-copy server has and has not judged yet, kept in its database. */
export interface WaitingStore {
  /**
   * Keeps one write under what it waits for. Answers the writes its organization's budget pushed
   * out to make room, this one among them when it is its author's only one.
   */
  readonly keep: (
    entry: StoredEvent,
    ruling: Extract<Ruling, { kind: "waiting" }>,
    room: string,
  ) => Promise<Result<readonly Dropped[], StoreFailure>>;
  /** The writes that wait for any of these rows, oldest first. */
  readonly forRows: (keys: WriteKeys) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** One author's writes that wait for that author's access. */
  readonly forAuthor: (author: PeerId) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** The writes that wait for a build that knows more. */
  readonly unread: () => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** The writes stamped ahead of the clock whose time has come. */
  readonly due: (now: Temporal.Instant) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** Forgets writes that wait no longer: taken, or refused for good. */
  readonly settle: (ids: readonly EventId[]) => Promise<Result<void, StoreFailure>>;
  readonly has: (id: EventId) => boolean;
  /** Per author, each waiting sequence under the room it is in. */
  readonly rooms: () => ReadonlyMap<PeerId, ReadonlyMap<SeqNum, string>>;
  /** Per organization, how much waits against the budget. */
  readonly counts: () => ReadonlyMap<string, WaitingBudget>;
}

const dueAt = (entry: StoredEvent, ruling: Ruling): number | null =>
  ruling.kind === "waiting" && ruling.tag === "clock-ahead"
    ? entry.event.hlc[0].epochMilliseconds
    : null;

const entries = (rows: readonly SqlRow[]): Result<readonly StoredEvent[], StoreFailure> =>
  Result.all(rows.map(([core, sig]) => decodeStoredEvent([core ?? null, 0, sig ?? null])));

const pairs = (keys: WriteKeys): [TableName, RowKey][] => {
  const out: [TableName, RowKey][] = [];
  for (const [table, set] of keys) for (const key of set) out.push([table, key]);
  return out;
};

/**
 * Opens the waiting writes of a server over its database, with what each organization has
 * waiting read into memory: the ids and sizes, never the writes.
 */
export async function openWaitingStore(
  driver: SqlDriver,
  budget: WaitingBudget = WAITING_BUDGET,
): Promise<Result<WaitingStore, StoreFailure>> {
  const sql = waitingSql(driver);
  const read = await attempt("the waiting writes could not be read", () =>
    onConnection(driver, async () => {
      for (const statement of sql.layout) await driver.run(statement);
      return driver.all(sql.selectAll);
    }),
  );
  if (read.isErr()) return Result.err(read.error);
  const kept = new Map<EventId, Kept & { readonly author: PeerId; readonly seq: SeqNum }>();
  let last = 0;
  for (const [peer, seq, room, bytes, at] of read.value) {
    const author = parsePeerId(String(peer));
    const numbered = parseSeqNum(Number(seq));
    if (author.isErr() || numbered.isErr())
      return Result.err(new Failure({ message: "a waiting write names no device or sequence" }));
    last = Math.max(last, Number(at));
    kept.set(eventId(author.value, numbered.value), {
      author: author.value,
      seq: numbered.value,
      room: String(room),
      bytes: Number(bytes),
      at: Number(at),
    });
  }

  const inRoom = (room: string) => [...kept.values()].filter((held) => held.room === room);
  /** The oldest write of whichever device has the most waiting in `room`. */
  const oldestOfLargest = (room: string) => {
    const byAuthor = new Map<PeerId, (typeof held)[number][]>();
    const held = inRoom(room);
    for (const one of held) byAuthor.set(one.author, [...(byAuthor.get(one.author) ?? []), one]);
    const largest = [...byAuthor.values()].sort((a, b) => b.length - a.length)[0] ?? [];
    return largest.reduce<(typeof held)[number] | undefined>(
      (oldest, one) => (oldest === undefined || one.at < oldest.at ? one : oldest),
      undefined,
    );
  };
  const over = (room: string): boolean => {
    const held = inRoom(room);
    return (
      held.length > budget.events || held.reduce((sum, one) => sum + one.bytes, 0) > budget.bytes
    );
  };
  const forget = async (author: PeerId, seq: SeqNum): Promise<void> => {
    await driver.run(sql.remove, [author, seq]);
    await driver.run(sql.removeRows, [author, seq]);
    kept.delete(eventId(author, seq));
  };
  const reading = (message: string, statement: string, bind: readonly (string | number)[]) =>
    attempt(message, () => onConnection(driver, () => driver.all(statement, [...bind]))).then(
      (rows) => rows.andThen(entries),
    );

  return Result.ok({
    keep: (entry, ruling, room) =>
      attempt("a waiting write could not be kept", () =>
        inTransaction(driver, async () => {
          const { event, core, sig } = entry;
          if (core === undefined || sig === undefined) return [];
          const already = kept.get(event.id);
          const at = already?.at ?? (last += 1);
          const bytes = core.byteLength + sig.byteLength;
          await driver.run(sql.upsert, [
            event.peerId,
            event.seqNum,
            room,
            ruling.tag,
            dueAt(entry, ruling),
            bytes,
            core,
            sig,
            at,
          ]);
          for (const [table, key] of ruling.rows ?? [])
            await driver.run(sql.upsertRow, [table, key, event.peerId, event.seqNum]);
          kept.set(event.id, { author: event.peerId, seq: event.seqNum, room, bytes, at });
          const dropped: Dropped[] = [];
          while (over(room)) {
            const oldest = oldestOfLargest(room);
            if (oldest === undefined) break;
            await forget(oldest.author, oldest.seq);
            dropped.push({ author: oldest.author, seq: oldest.seq, room });
          }
          return dropped;
        }),
      ),
    forRows: (keys) => {
      const named = pairs(keys);
      if (named.length === 0 || kept.size === 0) return Promise.resolve(Result.ok([]));
      return reading("the waiting writes could not be read", sql.selectByRows, [
        JSON.stringify(named),
      ]);
    },
    forAuthor: (author) =>
      kept.size === 0
        ? Promise.resolve(Result.ok([]))
        : reading("the waiting writes could not be read", sql.selectByAuthor, [author, "access"]),
    unread: () =>
      reading("the waiting writes could not be read", sql.selectByTag, ["unknown-table"]),
    due: (now) =>
      kept.size === 0
        ? Promise.resolve(Result.ok([]))
        : reading("the waiting writes could not be read", sql.selectDue, [now.epochMilliseconds]),
    settle: (ids) => {
      const gone = ids.flatMap((id) => kept.get(id) ?? []);
      if (gone.length === 0) return Promise.resolve(Result.ok(undefined));
      return attempt("a waiting write could not be forgotten", () =>
        inTransaction(driver, async () => {
          for (const { author, seq } of gone) await forget(author, seq);
        }),
      );
    },
    has: (id) => kept.has(id),
    rooms: () => {
      const rooms = new Map<PeerId, Map<SeqNum, string>>();
      for (const { author, seq, room } of kept.values())
        rooms.set(author, (rooms.get(author) ?? new Map()).set(seq, room));
      return rooms;
    },
    counts: () => {
      const counts = new Map<string, WaitingBudget>();
      for (const { room, bytes } of kept.values()) {
        const held = counts.get(room) ?? { events: 0, bytes: 0 };
        counts.set(room, { events: held.events + 1, bytes: held.bytes + bytes });
      }
      return counts;
    },
  });
}
