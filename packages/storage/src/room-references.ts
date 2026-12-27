import type { EventStore, StoreFailure, StoredEvent } from "@syncmesh/engine";
import type { EventId, EventRef, PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";

import { eventId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { sameContent, touchedRows } from "@syncmesh/wire";

import type { BlankLog } from "./blank-log.js";
import type { Placed } from "./waiting-events.js";
import type { WaitingStore } from "./waiting-store.js";

/** Per write, the ids of the events it refers to that may still be on their way to this server. */
export type Lacking = ReadonlyMap<EventId, readonly EventId[]>;

export interface ReferenceDeps {
  readonly events: Pick<EventStore, "has" | "holding">;
  readonly blanks: Pick<BlankLog, "stored">;
  readonly waiting: Pick<WaitingStore, "placed" | "read" | "awaited" | "landed" | "has">;
  /**
   * Every partition a device has had access to, ended or not. Given by a server that signs all
   * the access there is, and by no other: a device it signed none for writes nothing there.
   */
  readonly stood?: ((device: PeerId) => readonly PartitionKey[]) | undefined;
}

const refId = ({ peerId, seqNum }: Pick<EventRef, "peerId" | "seqNum">): EventId =>
  eventId(peerId, seqNum);

/** One event as it is sought: its id, and the one partition it would have to be in. */
const placeKey = (event: Placed): string => `${refId(event)} ${event.partition ?? ""}`;

/** Whether two events write a row in common, as far as this server can read both. */
const shareRow = (one: SyncEvent, other: SyncEvent): boolean => {
  if (one.sealed === true || other.sealed === true) return true;
  const rows = new Set(touchedRows(one).map(([table, key]) => `${table}\u0000${key}`));
  return touchedRows(other).some(([table, key]) => rows.has(`${table}\u0000${key}`));
};

/**
 * What a server makes of the events a write says its permission rested on
 * ({@link SyncEvent.basis}, D53): the ones that may still be on their way, which the write waits
 * for, and once none is, whether each is the event the write says it is. Neither grants anything:
 * the write is then judged by the rules, over the row as it stands.
 *
 * An event is sought in the write's own partition, and everything here is decided by what is in
 * that partition. One the server holds in another is not found, and nothing said, no wait and no
 * end of one tells it from an event the server never had: its author may be somebody whose
 * writes elsewhere are not this writer's to hear of.
 */
export function createReferences({ events, blanks, waiting, stood }: ReferenceDeps) {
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

  /** Whether a write of that number waits here to be judged, in the partition it is sought in. */
  const waitsHere = async (event: Placed): Promise<Result<boolean, StoreFailure>> => {
    if (!waiting.has(refId(event))) return Result.ok(false);
    const kept = await waiting.read(refId(event));
    return kept.map((entry) => entry?.event.partition === event.partition);
  };

  /**
   * The events sought that may still come. One is no longer waited for once it cannot: its author
   * never had access to the partition, or has a later write in it already, since one device's
   * writes arrive in the order it made them. So a write that names an event of another partition
   * is judged as soon as one that names an event nobody ever made.
   */
  const onTheirWay = (
    sought: readonly Placed[],
  ): Promise<Result<ReadonlySet<string>, StoreFailure>> =>
    Result.gen(async function* () {
      const coming = new Set<string>();
      const unique = [...new Map(sought.map((event) => [placeKey(event), event])).values()];
      for (const { event, held: here, top } of yield* Result.await(waiting.placed(unique))) {
        const { peerId, partition, seqNum } = event;
        const stranger =
          partition !== undefined && stood !== undefined && !stood(peerId).includes(partition);
        if (here || stranger) continue;
        const passed = Number(seqNum) <= top;
        if (!passed || (yield* Result.await(waitsHere(event)))) coming.add(placeKey(event));
      }
      return Result.ok(coming);
    });

  const soughtBy = ({ basis = [], partition }: SyncEvent): readonly Placed[] =>
    basis.map(({ peerId, seqNum }) =>
      partition === undefined ? { peerId, seqNum } : { peerId, seqNum, partition },
    );

  /**
   * The writes of one batch that lack an event they refer to. One the batch itself brings is not
   * lacking, unless it is itself held back for one of its own. A write the log already holds
   * lacks nothing.
   */
  const lacking = (entries: readonly StoredEvent[]): Promise<Result<Lacking, StoreFailure>> =>
    Result.gen(async function* () {
      const lacks = new Map<EventId, readonly EventId[]>();
      const naming = entries.flatMap(({ event }) => (event.basis === undefined ? [] : [event]));
      if (naming.length === 0) return Result.ok(lacks);
      const known = yield* Result.await(held(naming.map(({ id }) => id)));
      const coming = yield* Result.await(onTheirWay(naming.flatMap(soughtBy)));
      const here = new Set(entries.map(({ event }) => placeKey(event)));
      // a write held back holds back the ones in the batch that refer to it
      for (let before = -1; before < lacks.size;) {
        before = lacks.size;
        for (const event of naming) {
          if (known.has(event.id) || lacks.has(event.id)) continue;
          const away = soughtBy(event).filter(
            (to) => coming.has(placeKey(to)) && (!here.has(placeKey(to)) || lacks.has(refId(to))),
          );
          if (away.length > 0) lacks.set(event.id, away.map(refId));
        }
      }
      return Result.ok(lacks);
    });

  /**
   * What is wrong with the first reference of a write that does not hold; `undefined` when each
   * names an event this server accepted, with that content, in the write's partition, that wrote
   * a row the write changes.
   */
  const fault = async (event: SyncEvent): Promise<string | undefined> => {
    for (const ref of event.basis ?? []) {
      const found = await blanks.stored(ref.peerId, ref.seqNum);
      const about = `it refers to ${refId(ref)}, which`;
      if (found === undefined || found.event.partition !== event.partition)
        return `${about} is no write this partition holds`;
      if (found.event.blank !== undefined) return `${about} was refused`;
      if (ref.hash !== undefined && !sameContent(ref.hash, found))
        return `${about} is another write here`;
      if (!shareRow(event, found.event)) return `${about} wrote another row`;
    }
    return undefined;
  };

  /**
   * The waiting writes whose events are on their way no longer, taken off what they waited for: a
   * stop came between the commit that stored the last of them and the look at what waited for it.
   */
  const interrupted = (): Promise<Result<readonly StoredEvent[], StoreFailure>> =>
    Result.gen(async function* () {
      const awaited = yield* Result.await(waiting.awaited());
      const coming = yield* Result.await(onTheirWay(awaited));
      const arrived = awaited.filter((event) => !coming.has(placeKey(event)));
      return arrived.length === 0 ? Result.ok([]) : waiting.landed(new Map(), arrived);
    });

  return { lacking, fault, interrupted };
}
