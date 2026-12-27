import type { Ruling, StoreFailure, StoredEvent, WriteKeys } from "@syncmesh/engine";
import type { EventId, PeerId, RowKey, SeqNum, TableName } from "@syncmesh/kernel";

import { StoreFailure as Failure } from "@syncmesh/engine";
import { eventId, parsePeerId, parseSeqNum } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { SqlDriver, SqlRow } from "./driver.js";
import type { Placed, SoughtEvents } from "./waiting-events.js";

import { decodeStoredEvent } from "./event-store.js";
import { attempt, inTransaction, onConnection } from "./sql.js";
import { awaitedTable, createAwaitedEvents } from "./waiting-events.js";
import {
  type Kept,
  type WaitingBudget,
  WAITING_BUDGET,
  createWaitingPools,
} from "./waiting-pools.js";
import { waitingSql } from "./waiting-sql.js";

export type { WaitingBudget } from "./waiting-pools.js";
export { WAITING_BUDGET } from "./waiting-pools.js";

/** A waiting write dropped to keep its organization inside its budget. */
export interface Dropped {
  readonly author: PeerId;
  readonly seq: SeqNum;
  readonly room: string;
}

/** Who a write that begins to wait is charged to, and whether any access stands behind it. */
export interface Charged {
  /** The seat that brought it; absent for one judged again, which keeps the seat it had. */
  readonly seat?: PeerId | undefined;
  /** Whether the bringer's access or the author's names the write's partition. */
  readonly granted: boolean;
  readonly now: Temporal.Instant;
}

/** What keeping one write did. */
export interface KeptWaiting {
  /** The writes pushed out to make room, this one among them when it was the oldest of its seat. */
  readonly dropped: readonly Dropped[];
  /** Whether its author is owed an answer: it was not waiting before, or waits for something else now. */
  readonly news: boolean;
}

/** The writes a one-copy server has and has not judged yet, kept in its database. */
export interface WaitingStore extends SoughtEvents {
  /**
   * Keeps one write under what it waits for, charged to the seat that brought it. A write no
   * access record stands behind goes in the one small pool of strays, which expires and never
   * displaces an organization's.
   */
  readonly keep: (
    entry: StoredEvent,
    ruling: Extract<Ruling, { kind: "waiting" }>,
    room: string,
    charged: Charged,
  ) => Promise<Result<KeptWaiting, StoreFailure>>;
  /**
   * Rows arrived, and events: no write waits for them any longer, nor for an earlier event of the
   * same author in the same partition, which would have come before it. Answers the writes that
   * waited for a row or an event and now wait for none, oldest first: the ones to judge again.
   */
  readonly landed: (
    keys: WriteKeys,
    events?: readonly Placed[],
  ) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** The waiting write itself. */
  readonly read: (id: EventId) => Promise<Result<StoredEvent | undefined, StoreFailure>>;
  /** One author's writes that wait for any of these rows: a blank ruled the rows' insert out. */
  readonly ruledOut: (
    keys: WriteKeys,
    author: PeerId,
  ) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** One author's writes that wait for that author's access. */
  readonly forAuthor: (author: PeerId) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** The writes that wait for a build that knows more. */
  readonly unread: () => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** The writes stamped ahead of the clock whose time has come. */
  readonly due: (now: Temporal.Instant) => Promise<Result<readonly StoredEvent[], StoreFailure>>;
  /** Forgets writes that wait no longer: taken, or refused for good. */
  readonly settle: (ids: readonly EventId[]) => Promise<Result<void, StoreFailure>>;
  /** Drops the strays kept past their time. Answers the ones dropped. */
  readonly expire: (now: Temporal.Instant) => Promise<Result<readonly Dropped[], StoreFailure>>;
  /**
   * Forgets every waiting write the log already holds: one a stop left listed after the log
   * took it waits for nothing.
   */
  readonly reconcile: (
    held: (id: EventId) => Promise<Result<boolean, StoreFailure>>,
  ) => Promise<Result<void, StoreFailure>>;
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

/** One kept write as `selectAll` reads it back. */
const keptRow = (row: SqlRow): Result<readonly [EventId, Kept], StoreFailure> => {
  const [peer, seq, room, bytes, at, tag, payer, stray, keptMs] = row;
  const author = parsePeerId(String(peer));
  const numbered = parseSeqNum(Number(seq));
  if (author.isErr() || numbered.isErr())
    return Result.err(new Failure({ message: "a waiting write names no device or sequence" }));
  return Result.ok([
    eventId(author.value, numbered.value),
    {
      author: author.value,
      seq: numbered.value,
      room: String(room),
      tag: String(tag),
      bytes: Number(bytes),
      at: Number(at),
      payer: String(payer ?? ""),
      stray: Number(stray) === 1,
      keptAt: Temporal.Instant.fromEpochMilliseconds(Number(keptMs)),
    },
  ]);
};

/**
 * One write as it is kept: what it was kept as before, where that was said, and otherwise what
 * it is charged as now. Access that arrived since stands behind it from now on; a write is never
 * made a stray again.
 */
const keptAs = (
  { event }: StoredEvent,
  held: Pick<Kept, "room" | "tag" | "bytes">,
  charged: Charged,
  already: Kept | undefined,
  next: () => number,
): Kept => ({
  author: event.peerId,
  seq: event.seqNum,
  ...held,
  at: already?.at ?? next(),
  payer: already?.payer ?? charged.seat ?? "",
  stray: !charged.granted && already?.stray !== false,
  keptAt: already?.keptAt ?? charged.now,
});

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
  const pools = createWaitingPools(budget);
  let last = 0;
  for (const row of read.value) {
    const kept = keptRow(row);
    if (kept.isErr()) return Result.err(kept.error);
    last = Math.max(last, kept.value[1].at);
    pools.add(...kept.value);
  }

  const forget = async ({ author, seq }: Pick<Kept, "author" | "seq">): Promise<Dropped[]> => {
    await driver.run(sql.remove, [author, seq]);
    await driver.run(sql.removeRows, [author, seq]);
    const gone = pools.remove(eventId(author, seq));
    return gone === undefined ? [] : [{ author, seq, room: gone.room }];
  };
  const reading = (statement: string, bind: readonly (string | number)[]) =>
    attempt("the waiting writes could not be read", () =>
      onConnection(driver, () => driver.all(statement, [...bind])),
    ).then((rows) => rows.andThen(entries));
  const none = Promise.resolve(Result.ok<readonly StoredEvent[], StoreFailure>([]));

  const { awaitedUpTo, ...sought } = createAwaitedEvents(driver, sql);
  return Result.ok({
    ...sought,
    keep: (entry, ruling, room, charged) =>
      attempt("a waiting write could not be kept", () =>
        inTransaction(driver, async () => {
          const { event, core, sig } = entry;
          if (core === undefined || sig === undefined) return { dropped: [], news: false };
          const already = pools.get(event.id);
          const held = { room, tag: ruling.tag, bytes: core.byteLength + sig.byteLength };
          const kept = keptAs(entry, held, charged, already, () => (last += 1));
          await driver.run(sql.upsert, [
            kept.author,
            kept.seq,
            room,
            kept.tag,
            dueAt(entry, ruling),
            kept.bytes,
            core,
            sig,
            kept.at,
            kept.payer,
            kept.stray ? 1 : 0,
            kept.keptAt.epochMilliseconds,
          ]);
          for (const [table, key] of [
            ...(ruling.rows ?? []),
            ...(ruling.events ?? []).map((id) => [awaitedTable(event.partition), id] as const),
          ])
            await driver.run(sql.upsertRow, [table, key, kept.author, kept.seq]);
          pools.add(event.id, kept);
          const dropped: Dropped[] = [];
          for (let over = pools.overflow(kept); over !== undefined; over = pools.overflow(kept))
            dropped.push(...(await forget(over)));
          return { dropped, news: already?.tag !== kept.tag };
        }),
      ),
    landed: (keys, events = []) => {
      if (pools.size() === 0 || keys.size + events.length === 0) return none;
      return attempt("the waiting writes could not be read", () =>
        inTransaction(driver, async () => {
          const named: (readonly [string, string])[] = pairs(keys);
          for (const event of events) named.push(...(await awaitedUpTo(event)));
          if (named.length === 0) return [];
          await driver.run(sql.removeLanded, [JSON.stringify(named)]);
          return driver.all(sql.selectLanded, ["row-not-arrived"]);
        }),
      ).then((rows) => rows.andThen(entries));
    },
    read: (id) => {
      const held = pools.get(id);
      if (held === undefined) return Promise.resolve(Result.ok(undefined));
      return reading(sql.selectOne, [held.author, held.seq]).then((found) =>
        found.map(([entry]) => entry),
      );
    },
    ruledOut: (keys, author) => {
      const named = pairs(keys);
      if (named.length === 0 || pools.size() === 0) return none;
      return reading(sql.selectByAuthorRows, [JSON.stringify(named), author]);
    },
    forAuthor: (author) =>
      pools.size() === 0 ? none : reading(sql.selectByAuthor, [author, "access"]),
    unread: async () => {
      const tables = await reading(sql.selectByTag, ["unknown-table"]);
      if (tables.isErr()) return tables;
      const rules = await reading(sql.selectByTag, ["unknown-rule"]);
      return rules.map((held) => [...tables.value, ...held]);
    },
    due: (now) => (pools.size() === 0 ? none : reading(sql.selectDue, [now.epochMilliseconds])),
    settle: (ids) => {
      const gone = ids.flatMap((id) => pools.get(id) ?? []);
      if (gone.length === 0) return Promise.resolve(Result.ok(undefined));
      return attempt("a waiting write could not be forgotten", () =>
        inTransaction(driver, async () => {
          for (const held of gone) await forget(held);
        }),
      );
    },
    expire: (now) => {
      const gone = pools.expired(now);
      if (gone.length === 0) return Promise.resolve(Result.ok([]));
      return attempt("a waiting write could not be forgotten", () =>
        inTransaction(driver, async () => {
          const dropped: Dropped[] = [];
          for (const held of gone) dropped.push(...(await forget(held)));
          return dropped;
        }),
      );
    },
    reconcile: async (held) => {
      const taken: Pick<Kept, "author" | "seq">[] = [];
      for (const [author, seqs] of pools.rooms())
        for (const seq of seqs.keys())
          if ((await held(eventId(author, seq))).unwrapOr(false)) taken.push({ author, seq });
      if (taken.length === 0) return Result.ok(undefined);
      return attempt("a waiting write could not be forgotten", () =>
        inTransaction(driver, async () => {
          for (const one of taken) await forget(one);
        }),
      );
    },
    has: pools.has,
    rooms: pools.rooms,
    counts: pools.counts,
  });
}
