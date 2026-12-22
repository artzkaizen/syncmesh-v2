import type { EventStore, StoreFailure, StoredEvent } from "@syncmesh/engine";
import type { EventId, EventRef, SyncEvent } from "@syncmesh/kernel";

import { eventId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { sameContent, touchedRows } from "@syncmesh/wire";

import type { BlankLog } from "./blank-log.js";
import type { WaitingStore } from "./waiting-store.js";

/** Per write, the ids of the events it refers to and this server has not been sent. */
export type Lacking = ReadonlyMap<EventId, readonly EventId[]>;

export interface ReferenceDeps {
  readonly events: Pick<EventStore, "has" | "holding" | "compacted">;
  readonly blanks: Pick<BlankLog, "stored">;
}

const refId = ({ peerId, seqNum }: EventRef): EventId => eventId(peerId, seqNum);

/** Whether two events write a row in common, as far as this server can read both. */
const shareRow = (one: SyncEvent, other: SyncEvent): boolean => {
  if (one.sealed === true || other.sealed === true) return true;
  const rows = new Set(touchedRows(one).map(([table, key]) => `${table}\u0000${key}`));
  return touchedRows(other).some(([table, key]) => rows.has(`${table}\u0000${key}`));
};

/**
 * What a server makes of the events a write says its permission rested on
 * ({@link SyncEvent.basis}, D53): the ones it has yet to be sent, which the write waits for, and
 * once they are there, whether each is the event the write says it is. Neither grants anything:
 * the write is then judged by the rules, over the row as it stands.
 */
export function createReferences({ events, blanks }: ReferenceDeps) {
  const held = async (
    ids: readonly EventId[],
  ): Promise<Result<ReadonlySet<EventId>, StoreFailure>> => {
    if (events.holding !== undefined) return events.holding(ids);
    const found = new Set<EventId>();
    for (const id of ids) {
      const has = await events.has(id);
      if (has.isErr()) return Result.err(has.error);
      if (has.value) found.add(id);
    }
    return Result.ok(found);
  };

  /** The events referred to that never reached this log: neither held, nor blanked, nor trimmed. */
  const absent = (
    refs: readonly EventRef[],
    known: ReadonlySet<EventId>,
  ): Promise<Result<ReadonlySet<EventId>, StoreFailure>> =>
    Result.gen(async function* () {
      const missing = new Set<EventId>();
      for (const ref of refs) {
        const id = refId(ref);
        if (known.has(id) || missing.has(id)) continue;
        const trimmed = yield* Result.await(
          events.compacted({ id, peerId: ref.peerId, seqNum: ref.seqNum }),
        );
        if (!trimmed) missing.add(id);
      }
      return Result.ok(missing);
    });

  /**
   * The writes of one batch that lack an event they refer to. One the batch itself brings is not
   * lacking, unless it is itself held back for one of its own. A write the log already holds
   * lacks nothing.
   */
  const lacking = (entries: readonly StoredEvent[]): Promise<Result<Lacking, StoreFailure>> =>
    Result.gen(async function* () {
      const lacks = new Map<EventId, readonly EventId[]>();
      const naming = entries.flatMap(({ event: { id, basis } }) =>
        basis === undefined ? [] : [{ id, basis }],
      );
      if (naming.length === 0) return Result.ok(lacks);
      const refs = naming.flatMap(({ basis }) => basis);
      const known = yield* Result.await(
        held([...new Set([...naming.map(({ id }) => id), ...refs.map(refId)])]),
      );
      const missing = yield* Result.await(absent(refs, known));
      const here = new Set(entries.map(({ event }) => event.id));
      // a write held back holds back the ones in the batch that refer to it
      for (let before = -1; before < lacks.size;) {
        before = lacks.size;
        for (const { id, basis } of naming) {
          if (known.has(id) || lacks.has(id)) continue;
          const gone = basis.map(refId).filter((to) => missing.has(to));
          const away = gone.filter((to) => !here.has(to) || lacks.has(to));
          if (away.length > 0) lacks.set(id, away);
        }
      }
      return Result.ok(lacks);
    });

  /**
   * What is wrong with the first reference of a write that does not hold, now that the log has
   * the events referred to; `undefined` when each names an event this server accepted, with that
   * content, in the write's partition, that wrote a row the write changes. One trimmed since is
   * not read again.
   */
  const fault = async (event: SyncEvent): Promise<string | undefined> => {
    for (const ref of event.basis ?? []) {
      const found = await blanks.stored(ref.peerId, ref.seqNum);
      if (found === undefined) continue;
      const about = `it refers to ${refId(ref)}, which`;
      if (found.event.blank !== undefined) return `${about} was refused`;
      if (ref.hash !== undefined && !sameContent(ref.hash, found))
        return `${about} is another write here`;
      if (found.event.partition !== event.partition) return `${about} is in another partition`;
      if (!shareRow(event, found.event)) return `${about} wrote another row`;
    }
    return undefined;
  };

  /**
   * The waiting writes whose events the log holds already, taken off what they waited for: a stop
   * came between the commit that stored the last of them and the look at what waited for it.
   */
  const interrupted = (
    waiting: Pick<WaitingStore, "awaited" | "landed">,
  ): Promise<Result<readonly StoredEvent[], StoreFailure>> =>
    Result.gen(async function* () {
      const awaited = yield* Result.await(waiting.awaited());
      const arrived = awaited.length === 0 ? [] : [...(yield* Result.await(held(awaited)))];
      return arrived.length === 0 ? Result.ok([]) : waiting.landed(new Map(), arrived);
    });

  return { lacking, fault, interrupted };
}
