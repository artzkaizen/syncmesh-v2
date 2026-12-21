import type { EventId, KeyedRecord, MergeSpec, PeerId, Stamp } from "@syncmesh/kernel";

import { eventStamp } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { EventStore, StoreFailure, StoredEvent } from "./store.js";

import { withoutBlanked } from "./blank-rows.js";

export interface BlankIndexDeps {
  readonly store: Pick<EventStore, "all">;
  /** Whether the engine holds its rows: one that loads them on demand strips nothing from a record. */
  readonly holdsRows: boolean;
  readonly merge: MergeSpec | undefined;
}

/**
 * The blanks an engine's log holds, by id: read from the log once, and kept as blanks are
 * stored. What a peer is offered in place of a write, and what a peer's own records are held
 * against before they join this device's rows.
 */
export function createBlankIndex(deps: BlankIndexDeps) {
  /** `undefined` before the log was read for them. */
  let known: Map<EventId, StoredEvent> | undefined;

  const from = (held: readonly StoredEvent[]) =>
    new Map(
      held.flatMap((entry) => (entry.event.blank === undefined ? [] : [[entry.event.id, entry]])),
    );

  /** The blanks held, read from the log the first time they are asked for. */
  const held = async (): Promise<Result<ReadonlyMap<EventId, StoredEvent>, StoreFailure>> =>
    known === undefined
      ? (await deps.store.all()).map((log) => (known ??= from(log)))
      : Result.ok(known);

  return {
    /** The whole log was just read: the blanks in it are the blanks held. */
    read: (log: readonly StoredEvent[]): void => void (known = from(log)),
    /** Whether the log is known to hold a blank at `id`. */
    holds: (id: EventId): boolean => known?.has(id) === true,
    note: (entry: StoredEvent): void => void known?.set(entry.event.id, entry),
    api: {
      /** The blanks this log holds that stand for one author's writes. */
      blanksBy: async (author: PeerId): Promise<Result<readonly StoredEvent[], StoreFailure>> =>
        (await held()).map((all) =>
          [...all.values()].filter(({ event }) => event.peerId === author),
        ),
      /** Every blank this log holds. */
      blanksHeld: async (): Promise<Result<readonly StoredEvent[], StoreFailure>> =>
        (await held()).map((all) => [...all.values()]),
      /**
       * `rows` as a peer handed them, without what the blanks this log holds rule out: the peer
       * may not have been handed a blank yet, and its record must not bring the write back.
       */
      unblanked: async (
        rows: readonly KeyedRecord[],
      ): Promise<Result<readonly KeyedRecord[], StoreFailure>> => {
        if (!deps.holdsRows) return Result.ok(rows);
        const all = await held();
        if (all.isErr()) return Result.err(all.error);
        if (all.value.size === 0) return Result.ok(rows);
        const stamps = new Map<string, Stamp[]>();
        for (const { event } of all.value.values())
          for (const [table, key] of event.blank?.touched ?? []) {
            const row = `${table}\u0000${key}`;
            stamps.set(row, [...(stamps.get(row) ?? []), eventStamp(event)]);
          }
        return Result.ok(
          rows.flatMap((row) => {
            const ruled = stamps.get(`${row.table}\u0000${row.key}`);
            if (ruled === undefined) return [row];
            const record = withoutBlanked(row.record, ruled, deps.merge?.get(row.table));
            return record === undefined ? [] : [{ ...row, record }];
          }),
        );
      },
    },
  };
}
