import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { isWithin } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { GrantRecord } from "./grant-record.js";

import { decodeCbor } from "./cbor-decode.js";
import {
  joinGrant,
  readGrantOrigin,
  recordSlot,
  sameRecord,
  splitGrant,
  type SignedRecord,
} from "./grant-bundle.js";
import { decodeRecordOrigin } from "./grant-record.js";
import {
  createGrant,
  grantAt,
  keepVerified,
  standingRecords,
  verifyRecord,
  type Grant,
  type GrantError,
} from "./grant.js";
import { bytesToHex } from "./hex.js";
import { isKeyRecord } from "./key-fields.js";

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
  /**
   * This device works in these partitions from now on, and says so once: a grant that covers one
   * without naming it, as an organization's admin's does every workspace, names it from here.
   */
  readonly open: (partitions: Iterable<PartitionKey>) => void;
  /** Stops working in them: a grant names them only where a record of its own does. */
  readonly close: (partitions: Iterable<PartitionKey>) => void;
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

/** Another key whose word on access is taken. */
export interface EarlierKey {
  readonly key: PeerId;
  /** What it signed after this is not believed. */
  readonly until: Temporal.Instant;
  /** The only devices it is believed about; absent, every one. */
  readonly devices?: ReadonlySet<PeerId> | undefined;
}

export interface GrantRegistryOptions {
  readonly issuer: PeerId;
  /** Keys that signed access before it, or beside it, each believed for what it signed by a time. */
  readonly earlier?: readonly EarlierKey[] | undefined;
  /** The records of the server's keys this device holds, which every grant it hands on carries. */
  readonly keys?: (() => readonly SignedRecord[]) | undefined;
  /** Told of the records of the server's keys a grant arrived with. */
  readonly onKeys?: ((records: readonly SignedRecord[]) => void) | undefined;
  readonly now: () => Temporal.Instant;
  /**
   * Told of a record the issuer signed and this build cannot read, once for each. It is left out,
   * and what is held about its partition goes on standing, so whoever runs the device is told.
   */
  readonly onUnread?: (error: GrantError) => void;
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

/** `next` over what is held, as {@link standingRecords} reads the two together. */
function mergeRecords(
  current: HeldGrant | undefined,
  next: readonly HeldRecord[],
  opened: ReadonlySet<PartitionKey>,
): HeldGrant {
  const held = standingRecords([...(current?.records.values() ?? []), ...next]);
  const records = new Map(held.map((each) => [recordSlot(each.record), each]));
  if (current !== undefined && sameRecords(current.records, records)) return current;
  return {
    records,
    grant: readRecords(held, opened),
    wire: joinGrant(held),
  };
}

/** One record, by the key that signs access now or, for what one before it signed in its time, by that one. */
const verifyBy = (
  signed: SignedRecord,
  { issuer, earlier = [] }: Pick<GrantRegistryOptions, "issuer" | "earlier">,
): ResultType<GrantRecord, GrantError> => {
  const now = verifyRecord(signed, [issuer]);
  if (now.isOk()) return now;
  for (const { key, until, devices } of earlier) {
    const before = verifyRecord(signed, [key]);
    if (before.isErr() || devices?.has(before.value.device) === false) continue;
    if (Temporal.Instant.compare(before.value.issuedAt, until) <= 0) return before;
  }
  return now;
};

/** Records already found signed, as the one grant they are, with what this device has opened. */
const readRecords = (records: readonly HeldRecord[], opened: ReadonlySet<PartitionKey>): Grant =>
  keepVerified(records.map(({ record }) => Result.ok(record)))
    .map((verified) => createGrant(verified, opened))
    .unwrap();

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

  /** The signatures of the unreadable records already told of: each comes again with every offer. */
  const told = new Set<string>();
  const report = ({ sig }: SignedRecord, error: GrantError): void => {
    if (error._tag === "BadGrantSignature" || told.has(bytesToHex(sig))) return;
    told.add(bytesToHex(sig));
    options.onUnread?.(error);
  };

  const register: GrantRegistry["register"] = (wire) =>
    splitGrant(wire).andThen((all): ResultType<Grant, GrantError> => {
      const about = all.filter(isKeyRecord);
      if (about.length > 0) options.onKeys?.(about);
      const signed = about.length === 0 ? all : all.filter((each) => !isKeyRecord(each));
      const read = signed.map((each): ResultType<HeldRecord, GrantError> => {
        const back = known(each);
        if (back !== undefined) return Result.ok(back);
        const verified = verifyBy(each, options);
        if (verified.isErr()) report(each, verified.error);
        return verified.map((record) => ({ ...each, record }));
      });
      const arrived = read.flatMap((each) => each.map((record) => [record]).unwrapOr([]));
      const kept = keepVerified(read.map((each) => each.map(({ record }) => record)));
      if (kept.isErr()) return Result.err(kept.error);
      const { device } = kept.value[0];
      const current = held.get(device);
      const next = mergeRecords(
        current,
        arrived.filter(({ record }) => record.device === device),
        opened,
      );
      if (next === current) return Result.ok(next.grant);
      held.set(device, next);
      for (const listener of listeners) listener(next.grant, next.wire);
      return Result.ok(next.grant);
    });

  const opened = new Set<PartitionKey>();
  /** Reads again each grant that covers, without naming it, something that was opened or closed. */
  const reread = (moved: readonly PartitionKey[]): void => {
    for (const [device, current] of held) {
      const covers = current.grant.within.some((each) =>
        moved.some((partition) => isWithin(partition, each.partition, each.of)),
      );
      if (!covers) continue;
      const next = { ...current, grant: readRecords([...current.records.values()], opened) };
      held.set(device, next);
      for (const listener of listeners) listener(next.grant, next.wire);
    }
  };

  const live = (device: PeerId): Grant | undefined => {
    const entry = held.get(device);
    return entry === undefined ? undefined : grantAt(entry.grant, options.now());
  };

  /** A grant as it leaves this device: with what it takes to believe who signed it. */
  const handed = <W extends Uint8Array | undefined>(wire: W): W => {
    const keys = options.keys?.() ?? [];
    if (wire === undefined || keys.length === 0) return wire;
    // SAFETY: bytes in, bytes out
    return joinGrant([...splitGrant(wire).unwrapOr([]), ...keys]) as W;
  };

  return {
    register,
    get: live,
    latest: (device) => held.get(device)?.grant,
    wire: (device) => (live(device) === undefined ? undefined : handed(held.get(device)?.wire)),
    allWires: () => [...held.values()].map((e) => handed(e.wire)),
    all: () => [...held.values()].map((e) => e.grant),
    open: (partitions) => {
      const fresh = [...partitions].filter((partition) => !opened.has(partition));
      for (const partition of fresh) opened.add(partition);
      if (fresh.length > 0) reread(fresh);
    },
    close: (partitions) => {
      const gone = [...partitions].filter((partition) => opened.delete(partition));
      if (gone.length > 0) reread(gone);
    },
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

/**
 * The signed bytes a registry holds for a device, lapsed or not: a grant that ended is still what
 * its earlier writes are judged by.
 */
export const heldGrantWire = (
  grants: Pick<GrantRegistry, "wire" | "allWires">,
  device: PeerId,
): Uint8Array | undefined =>
  grants.wire(device) ??
  grants.allWires().find((wire) => readGrantOrigin(wire).unwrapOr(undefined)?.device === device);
