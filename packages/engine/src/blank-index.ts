import type { EventId, KeyedRecord, MergeSpec, PeerId, State } from "@syncmesh/kernel";

import { counterWrites, eventStamp, getRecord } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { EventStore, StoreFailure, StoredEvent } from "./store.js";
import type { Cursors } from "./sync.js";

import { withoutBlanked, type RuledOut } from "./blank-rows.js";
import { checkCounterRows } from "./counter-rows.js";

type Excluded = Pick<RuledOut, "id" | "stamp">;

export interface BlankIndexDeps {
  readonly store: Pick<EventStore, "all" | "compacted">;
  readonly getState: () => State;
  readonly floor: () => Cursors;
  /** Whether the engine holds its rows: one that loads them on demand strips nothing from a record. */
  readonly holdsRows: boolean;
  readonly merge: MergeSpec | undefined;
}

const byRow = (blanks: Iterable<StoredEvent>) => {
  const writes = new Map<string, Excluded[]>();
  for (const { event } of blanks)
    for (const [table, key] of event.blank?.touched ?? []) {
      const row = `${table}\u0000${key}`;
      writes.set(row, [...(writes.get(row) ?? []), { id: event.id, stamp: eventStamp(event) }]);
    }
  return writes;
};

/**
 * A compacted increment would still be in the local cell. Its signed blank may have gone
 * with the log, so check the log's holes before excluding it. The floor alone can also
 * cover events this device has never received.
 */
async function excludeCompacted(
  deps: BlankIndexDeps,
  row: KeyedRecord,
  floor: Cursors,
  ruled: Excluded[],
): Promise<Result<void, StoreFailure>> {
  const rules = deps.merge?.get(row.table);
  if (rules === undefined) return Result.ok(undefined);
  const held = getRecord(deps.getState(), row.table, row.key);
  for (const [column, cell] of row.record.cells) {
    if (rules.get(column) !== "counter") continue;
    for (const write of counterWrites(cell.value, held?.cells.get(column)?.value)) {
      const { id, stamp, seqNum, local } = write;
      if (id === undefined || local || seqNum > (floor.get(stamp.peer) ?? 0)) continue;
      if (ruled.some((other) => other.id === id)) continue;
      const gone = await deps.store.compacted({ id, peerId: stamp.peer, seqNum });
      if (gone.isErr()) return Result.err(gone.error);
      if (gone.value) ruled.push({ id, stamp });
    }
  }
  return Result.ok(undefined);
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
        const valid = checkCounterRows(rows, deps.merge);
        if (valid.isErr()) return Result.err(valid.error);
        if (!deps.holdsRows) return Result.ok(rows);
        const all = await held();
        if (all.isErr()) return Result.err(all.error);
        const floor = deps.floor();
        if (all.value.size === 0 && floor.size === 0) return Result.ok(rows);
        const writes = byRow(all.value.values());
        const checked: KeyedRecord[] = [];
        for (const row of rows) {
          const rules = deps.merge?.get(row.table);
          const ruled = writes.get(`${row.table}\u0000${row.key}`) ?? [];
          if (floor.size > 0) {
            const excluded = await excludeCompacted(deps, row, floor, ruled);
            if (excluded.isErr()) return Result.err(excluded.error);
          }
          const record = withoutBlanked(row.record, ruled, rules);
          if (record !== undefined) checked.push({ ...row, record });
        }
        return Result.ok(checked);
      },
    },
  };
}
