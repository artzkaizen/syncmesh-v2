import type { EventRef, PeerId, Stamp, State, SyncEvent } from "@syncmesh/kernel";

import { MAX_BASIS, compareHlc, compareStamp, getRecord } from "@syncmesh/kernel";
import { contentHash } from "@syncmesh/wire";

import type { Ack } from "./compaction.js";
import type { ReliedCell } from "./reliance.js";
import type { EventStore, StoredEvent } from "./store.js";
import type { ProbeEvent, StateLookup, Validator } from "./validate.js";

/** What naming the events a write rests on is read from. */
export interface BasisDeps {
  readonly peerId: PeerId;
  /** The device that refuses for good; absent, no write can lose for want of a reference. */
  readonly keyHolder: PeerId | undefined;
  /** What each peer said it holds: a write the key holder counted is not referred to. */
  readonly acks: ReadonlyMap<PeerId, Ack>;
  readonly validate?: Validator | undefined;
  readonly before: StateLookup;
  readonly getState: () => State;
}

/** The distinct stamps of the cells named, newest first; a cell the state does not hold has none. */
const cellStamps = (state: State, cells: readonly ReliedCell[]): readonly Stamp[] => {
  const stamps = cells.flatMap(
    ({ table, key, column }) => getRecord(state, table, key)?.cells.get(column)?.stamp ?? [],
  );
  return stamps
    .sort((a, b) => compareStamp(b, a))
    .filter((stamp, at) => {
      const last = stamps[at - 1];
      return last === undefined || compareStamp(last, stamp) !== 0;
    });
};

/**
 * What a write of this device's says it rests on ({@link SyncEvent.basis}): the events that wrote
 * the cells its permission was read from, so a key holder that lacks one waits for it. Nothing on
 * the key holder itself, or on a device that knows of none.
 */
export function createBasis(deps: BasisDeps) {
  const { peerId, keyHolder, acks, validate, before, getState } = deps;

  const reference = ({ event, core }: StoredEvent): EventRef | undefined => {
    const { peerId: author, seqNum, blank } = event;
    const held = keyHolder === undefined ? undefined : acks.get(keyHolder)?.cursors.get(author);
    if (blank !== undefined || author === keyHolder || seqNum <= (held ?? 0)) return undefined;
    // an own write is this device's to number: its sequence alone names it
    if (author === peerId) return { peerId, seqNum };
    // the bytes its author signed are what the key holder will hold; without them nothing is said
    return core === undefined ? undefined : { peerId: author, seqNum, hash: contentHash(core) };
  };

  return {
    /** The stamps an allowed write rests on, read with the state its verdict was reached over. */
    stamps: (probe: ProbeEvent): readonly Stamp[] =>
      keyHolder === undefined || keyHolder === peerId || probe.local === true
        ? []
        : cellStamps(getState(), validate?.relied?.(probe, before) ?? []),
    /**
     * The references for those stamps, the newest {@link MAX_BASIS} of them. An event the log no
     * longer holds is left out, and so is everything when the log cannot be read: a write is
     * never refused for want of a reference.
     */
    references: async (
      store: Pick<EventStore, "stamped">,
      stamps: readonly Stamp[],
    ): Promise<Pick<SyncEvent, "basis">> => {
      if (stamps.length === 0 || store.stamped === undefined) return {};
      const found = (await store.stamped(stamps)).unwrapOr([]);
      const basis = [...found]
        .sort((a, b) => compareHlc(b.event.hlc, a.event.hlc))
        .flatMap((entry) => reference(entry) ?? [])
        .slice(0, MAX_BASIS);
      return basis.length === 0 ? {} : { basis };
    },
  };
}
