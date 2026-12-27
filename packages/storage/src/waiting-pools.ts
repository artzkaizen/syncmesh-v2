import type { EventId, PeerId, SeqNum } from "@syncmesh/kernel";

import { Temporal } from "@syncmesh/temporal";

/**
 * What one organization may have waiting on a server (plan/api-redesign.md, 15.1 part 5). Over
 * either number, the seat that brought the most gives up its oldest waiting write, which is
 * answered "send again later".
 */
export interface WaitingBudget {
  readonly events: number;
  readonly bytes: number;
}

/** 10,000 events or 64 MiB for each organization. */
export const WAITING_BUDGET: WaitingBudget = { events: 10_000, bytes: 64 * 1024 * 1024 };

/**
 * What every write no access record stands behind may take together, on the whole server: the
 * pool is small, one write leaves it after {@link STRAY_KEPT}, and nothing in it is ever counted
 * against an organization.
 */
export const STRAY_BUDGET: WaitingBudget = { events: 256, bytes: 1024 * 1024 };

/** How long a write no access record stands behind is kept waiting. */
export const STRAY_KEPT = Temporal.Duration.from({ minutes: 10 });

/** One waiting write as memory keeps it: where it is, who brought it, how large, and how old. */
export interface Kept {
  readonly author: PeerId;
  readonly seq: SeqNum;
  readonly room: string;
  readonly tag: string;
  readonly bytes: number;
  /** The order it was first kept in: lower is older. */
  readonly at: number;
  /** The seat that brought it, and is charged for it; `""` when none is known. */
  readonly payer: string;
  /** No access record names its partition, the bringer's or the author's: it is in the small pool. */
  readonly stray: boolean;
  readonly keptAt: Temporal.Instant;
}

/** The pool a waiting write is counted in: its organization's, or the one small pool of strays. */
const poolOf = (kept: Pick<Kept, "room" | "stray">): string =>
  kept.stray ? "\u0000stray" : kept.room;

interface Pool {
  bytes: number;
  /** Per seat, the ids it brought, in the order they were kept. */
  readonly bySeat: Map<string, Set<EventId>>;
  size: number;
}

/**
 * What a server has waiting, counted as it changes: per organization and per seat within it,
 * and the strays apart. Nothing here is rebuilt on a read.
 */
export function createWaitingPools(budget: WaitingBudget) {
  const kept = new Map<EventId, Kept>();
  const pools = new Map<string, Pool>();
  /** Per author, each waiting sequence under the room it is in. */
  const rooms = new Map<PeerId, Map<SeqNum, string>>();
  const strays: WaitingBudget = {
    events: Math.min(STRAY_BUDGET.events, budget.events),
    bytes: Math.min(STRAY_BUDGET.bytes, budget.bytes),
  };

  const remove = (id: EventId): Kept | undefined => {
    const held = kept.get(id);
    if (held === undefined) return undefined;
    kept.delete(id);
    const pool = pools.get(poolOf(held));
    if (pool !== undefined) {
      pool.bytes -= held.bytes;
      pool.size -= 1;
      const seat = pool.bySeat.get(held.payer);
      seat?.delete(id);
      if (seat?.size === 0) pool.bySeat.delete(held.payer);
      if (pool.size === 0) pools.delete(poolOf(held));
    }
    const seqs = rooms.get(held.author);
    seqs?.delete(held.seq);
    if (seqs?.size === 0) rooms.delete(held.author);
    return held;
  };

  const add = (id: EventId, held: Kept): void => {
    remove(id);
    kept.set(id, held);
    const name = poolOf(held);
    const pool = pools.get(name) ?? { bytes: 0, size: 0, bySeat: new Map<string, Set<EventId>>() };
    pool.bytes += held.bytes;
    pool.size += 1;
    pool.bySeat.set(held.payer, (pool.bySeat.get(held.payer) ?? new Set()).add(id));
    pools.set(name, pool);
    rooms.set(held.author, (rooms.get(held.author) ?? new Map()).set(held.seq, held.room));
  };

  /** The oldest write of whichever seat has the most in the pool of `like`, while it is over. */
  const overflow = (like: Pick<Kept, "room" | "stray">): Kept | undefined => {
    const pool = pools.get(poolOf(like));
    const limit = like.stray ? strays : budget;
    if (pool === undefined || (pool.size <= limit.events && pool.bytes <= limit.bytes))
      return undefined;
    let most: ReadonlySet<EventId> | undefined;
    for (const ids of pool.bySeat.values())
      if (most === undefined || ids.size > most.size) most = ids;
    let oldest: Kept | undefined;
    for (const id of most ?? []) {
      const held = kept.get(id);
      if (held !== undefined && (oldest === undefined || held.at < oldest.at)) oldest = held;
    }
    return oldest;
  };

  return {
    get: (id: EventId) => kept.get(id),
    has: (id: EventId) => kept.has(id),
    add,
    remove,
    overflow,
    size: () => kept.size,
    /** The strays kept longer than {@link STRAY_KEPT}. */
    expired: (now: Temporal.Instant): readonly Kept[] => {
      const pool = pools.get(poolOf({ room: "", stray: true }));
      if (pool === undefined) return [];
      const before = now.subtract(STRAY_KEPT);
      const gone: Kept[] = [];
      for (const ids of pool.bySeat.values())
        for (const id of ids) {
          const held = kept.get(id);
          if (held !== undefined && Temporal.Instant.compare(held.keptAt, before) < 0)
            gone.push(held);
        }
      return gone;
    },
    rooms: (): ReadonlyMap<PeerId, ReadonlyMap<SeqNum, string>> => rooms,
    /** Per organization, how much waits against its budget; the strays are in none. */
    counts: (): ReadonlyMap<string, WaitingBudget> => {
      const counts = new Map<string, WaitingBudget>();
      for (const [name, pool] of pools)
        if (!name.startsWith("\u0000")) counts.set(name, { events: pool.size, bytes: pool.bytes });
      return counts;
    },
  };
}
