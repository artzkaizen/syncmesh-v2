import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";

import { Result } from "@syncmesh/result";

import type { GrantRecord } from "./grant-record.js";

import { decodeCbor } from "./cbor-decode.js";
import {
  joinGrant,
  recordSlot,
  sameRecord,
  splitGrant,
  supersedes,
  type SignedRecord,
} from "./grant-bundle.js";
import { decodeRecordOrigin } from "./grant-record.js";
import {
  createGrant,
  grantAt,
  keepVerified,
  verifyRecord,
  type Grant,
  type GrantError,
} from "./grant.js";

/** What an engine holds about other peers' grants, so it can answer "who is this author?" offline. */
export interface GrantRegistry {
  /**
   * Takes each record of a grant by itself: for each partition the newest-issued wins and an
   * older one is ignored, so a replay cannot raise or readmit anyone, and a grant that carries
   * some of a device's partitions leaves what is held of the others. A grant that has already
   * ended is kept too: `get` reads it as absent, and `latest` is what a write made before it
   * ended is judged by.
   */
  readonly register: (wire: Uint8Array) => Result<Grant, GrantError>;
  /** The device's grant, or `undefined` once it has expired — staleness, not a tombstone. */
  readonly get: (device: PeerId) => Grant | undefined;
  /**
   * The newest grant held for the device, ended or not. What a write is judged by, against the
   * write's own time: a device that was out of reach when its grant ended still has the work it
   * did before that taken, whenever it arrives. Anything deciding what a device may do **now**
   * asks `get`.
   */
  readonly latest: (device: PeerId) => Grant | undefined;
  /**
   * Every record held for this device, as signed bytes, or `undefined` if missing or expired.
   * Treat them as credentials, and cut them to their reader with `sliceGrant` before they leave.
   */
  readonly wire: (device: PeerId) => Uint8Array | undefined;
  /** Every wire held, each for `sliceGrant` to cut to whoever it is sent to. */
  readonly allWires: () => readonly Uint8Array[];
  /**
   * Every grant held, expired ones included — the same population `allWires` reports, decoded.
   * Expiry is a staleness bound rather than a tombstone (D08), so a lapsed grant still names the
   * account, role and partitions a renewal re-issues on; filtering here would leave an authority
   * unable to see the devices that most need renewing. Anything deciding what a device may do
   * must ask `get`, which does read expired as absent.
   */
  readonly all: () => readonly Grant[];
  readonly onRegistered: (listener: (grant: Grant, wire: Uint8Array) => void) => () => void;
  /**
   * A grant dropped from this registry. The mirror of `onRegistered`, and what keeps a store
   * that remembers grants from resurrecting one on the next restart.
   */
  readonly onForgotten: (listener: (device: PeerId) => void) => () => void;
  /** Withdraws it here only; the propagating form is a `_revocations` row. */
  readonly revoke: (device: PeerId) => void;
}

export interface GrantRegistryOptions {
  readonly issuer: PeerId;
  readonly now: () => Temporal.Instant;
}

interface HeldRecord extends SignedRecord {
  readonly record: GrantRecord;
}

/** One device's records by the partition each is about, and what they say together. */
interface HeldGrant {
  readonly records: ReadonlyMap<string, HeldRecord>;
  readonly grant: Grant;
  readonly wire: Uint8Array;
}

const newestRecord = (records: readonly HeldRecord[]) =>
  records.reduce((a, b) => (supersedes(b.record, a.record) ? b : a)).record;

/** `next` over what is held: the newer record of each partition, all of one account. */
function mergeRecords(current: HeldGrant | undefined, next: readonly HeldRecord[]): HeldGrant {
  const records = new Map(current?.records);
  let moved = current === undefined;
  for (const arrived of next) {
    const slot = recordSlot(arrived.record);
    const held = records.get(slot);
    if (held !== undefined && !supersedes(arrived.record, held.record)) continue;
    records.set(slot, arrived);
    moved = true;
  }
  // a device signed over to another account keeps nothing it held under the first
  const { account } = newestRecord([...records.values()]);
  for (const [slot, { record }] of records) if (record.account !== account) records.delete(slot);
  if (current !== undefined && (!moved || sameRecords(current.records, records))) return current;
  const held = [...records.values()];
  return {
    records,
    grant: keepVerified(held.map(({ record }) => Result.ok(record)))
      .map(createGrant)
      .unwrap(),
    wire: joinGrant(held),
  };
}

const sameRecords = (a: HeldGrant["records"], b: HeldGrant["records"]): boolean =>
  a.size === b.size && [...a].every(([slot, held]) => b.get(slot) === held);

export function createGrantRegistry(options: GrantRegistryOptions): GrantRegistry {
  const held = new Map<PeerId, HeldGrant>();
  const listeners = new Set<(grant: Grant, wire: Uint8Array) => void>();
  const forgotten = new Set<(device: PeerId) => void>();
  /** The record held already that these bytes are: one that comes back needs no second check. */
  const known = (signed: SignedRecord): HeldRecord | undefined => {
    const origin = decodeCbor(signed.core).andThen(decodeRecordOrigin).unwrapOr(undefined);
    if (origin === undefined) return undefined;
    const back = held.get(origin.device)?.records.get(recordSlot(origin));
    return back !== undefined && sameRecord(back, signed) ? back : undefined;
  };

  const register: GrantRegistry["register"] = (wire) =>
    splitGrant(wire).andThen((signed): ResultType<Grant, GrantError> => {
      const read = signed.map((each): ResultType<HeldRecord, GrantError> => {
        const back = known(each);
        return back === undefined
          ? verifyRecord(each, [options.issuer]).map((record) => ({ ...each, record }))
          : Result.ok(back);
      });
      const arrived = read.flatMap((each) => each.map((record) => [record]).unwrapOr([]));
      const kept = keepVerified(read.map((each) => each.map(({ record }) => record)));
      if (kept.isErr()) return Result.err(kept.error);
      const { device } = kept.value[0];
      const current = held.get(device);
      const next = mergeRecords(
        current,
        arrived.filter(({ record }) => record.device === device),
      );
      if (next === current) return Result.ok(next.grant);
      held.set(device, next);
      for (const listener of listeners) listener(next.grant, next.wire);
      return Result.ok(next.grant);
    });

  const live = (device: PeerId): Grant | undefined => {
    const entry = held.get(device);
    return entry === undefined ? undefined : grantAt(entry.grant, options.now());
  };

  return {
    register,
    get: live,
    latest: (device) => held.get(device)?.grant,
    wire: (device) => (live(device) === undefined ? undefined : held.get(device)?.wire),
    allWires: () => [...held.values()].map((e) => e.wire),
    all: () => [...held.values()].map((e) => e.grant),
    onRegistered: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onForgotten: (listener) => {
      forgotten.add(listener);
      return () => void forgotten.delete(listener);
    },
    revoke: (device) => {
      if (!held.delete(device)) return;
      for (const listener of forgotten) listener(device);
    },
  };
}
