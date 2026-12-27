import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { isWithin } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { CborValue } from "./cbor.js";

import { decodeCbor, type MalformedCbor } from "./cbor-decode.js";
import { encodeCbor } from "./cbor.js";
import {
  MalformedGrant,
  decodeRecordOrigin,
  type GrantRecordOrigin,
  type GrantScope,
} from "./grant-record.js";
import { bytesEqual } from "./hex.js";
import { isKeyRecord } from "./key-fields.js";

/** One record of a grant as it travels: its core, and the issuer's signature over exactly those bytes. */
export interface SignedRecord {
  readonly core: Uint8Array;
  readonly sig: Uint8Array;
}

/** Which device a grant is for and when its newest record was minted. */
export interface GrantOrigin {
  readonly device: PeerId;
  readonly issuedAt: Temporal.Instant;
}

const malformed = (message: string) => Result.err(new MalformedGrant({ message }));

const signedRecord = (value: CborValue): SignedRecord | undefined => {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [core, sig] = value;
  return core instanceof Uint8Array && sig instanceof Uint8Array ? { core, sig } : undefined;
};

/** A grant's bytes as its records, `[[core, sig], …]`, none of them judged. */
export function splitGrant(
  wire: Uint8Array,
): Result<readonly SignedRecord[], MalformedCbor | MalformedGrant> {
  return decodeCbor(wire).andThen((value) => {
    if (!Array.isArray(value) || value.length === 0) return malformed("a grant is not a list");
    const records = value.map(signedRecord);
    return records.every((record) => record !== undefined)
      ? Result.ok(records)
      : malformed("a record is not [core, sig]");
  });
}

export const joinGrant = (records: readonly SignedRecord[]): Uint8Array =>
  encodeCbor(records.map(({ core, sig }): CborValue => [core, sig]));

/** The slot a record fills among one device's: a newer one replaces it, and no other. */
export const recordSlot = ({ scope }: Pick<GrantRecordOrigin, "scope">): string =>
  scope === undefined
    ? ""
    : scope.kind === "within"
      ? `${scope.of} within ${scope.partition}`
      : scope.partition;

/** Whether a record's scope covers one partition: it names it, or names what it is within. */
export const scopeCovers = (scope: GrantScope, partition: PartitionKey): boolean =>
  scope.kind === "within"
    ? isWithin(partition, scope.partition, scope.of)
    : scope.partition === partition;

interface OriginRecord extends SignedRecord {
  readonly origin: GrantRecordOrigin;
}

const withOrigin = (signed: SignedRecord): Result<OriginRecord, MalformedCbor | MalformedGrant> =>
  decodeCbor(signed.core)
    .andThen(decodeRecordOrigin)
    .map((origin) => ({ ...signed, origin }));

/** The records of `wire` this build can place, unverified; an error when there are none. */
const placed = (
  wire: Uint8Array,
): Result<readonly OriginRecord[], MalformedCbor | MalformedGrant> =>
  splitGrant(wire).andThen((records) => {
    const found = records.flatMap((each) =>
      withOrigin(each)
        .map((record) => [record])
        .unwrapOr([]),
    );
    return found.length > 0 ? Result.ok(found) : malformed("this build reads no record of it");
  });

/**
 * Reads a grant's device and mint time *without* checking a signature, for a hop that routes
 * grants but holds no issuer key: the relay (D09/D14). No right follows from what it reads:
 * every receiver puts the same bytes through `GrantRegistry.register`, which verifies each
 * record. Anything that decides what a device may do must call `verifyGrant` instead.
 */
export const readGrantOrigin = (
  wire: Uint8Array,
): Result<GrantOrigin, MalformedCbor | MalformedGrant> =>
  placed(wire).map((records) => {
    const { device, issuedAt } = records
      .map((record) => record.origin)
      .reduce((a, b) => (Temporal.Instant.compare(b.issuedAt, a.issuedAt) > 0 ? b : a));
    return { device, issuedAt };
  });

/** What a grant's bytes say of the server's keys, beside its records of access. */
export const keyRecords = (wire: Uint8Array): readonly SignedRecord[] =>
  splitGrant(wire).unwrapOr([]).filter(isKeyRecord);

/** Who a grant is about to be sent to: the device, and the partitions its own access covers. */
export interface GrantReader {
  readonly device?: PeerId | undefined;
  readonly partitions: readonly PartitionKey[];
}

/**
 * The part of a grant one reader may be sent: whose the device is, and the records about
 * partitions the reader is in. It names no other partition and does not say that there are any.
 * A device's own grant is its to read whole.
 *
 * @returns `undefined` when the grant names partitions and the reader is in none of them.
 */
export function sliceGrant(wire: Uint8Array, reader: GrantReader): Uint8Array | undefined {
  const records = placed(wire).unwrapOr([]);
  if (records[0]?.origin.device === reader.device) return wire;
  const kept = records.filter(
    ({ origin: { scope } }) =>
      scope === undefined || reader.partitions.some((partition) => scopeCovers(scope, partition)),
  );
  const shares = kept.some(({ origin }) => origin.scope !== undefined);
  if (!shares && records.some(({ origin }) => origin.scope !== undefined)) return undefined;
  return kept.length === records.length ? wire : joinGrant([...kept, ...keyRecords(wire)]);
}

/**
 * The record of a grant that names no partition: what a reader in none of its partitions needs
 * to check a write that is in no partition either. `undefined` when the grant came without one.
 */
export function deviceRecord(wire: Uint8Array): Uint8Array | undefined {
  const own = placed(wire)
    .unwrapOr([])
    .filter(({ origin }) => origin.scope === undefined);
  return own.length === 0 ? undefined : joinGrant([...own, ...keyRecords(wire)]);
}

/**
 * Two grants of one device as one, the newer record of each partition kept, unverified as
 * {@link readGrantOrigin} is. `undefined` when `wire` brings nothing `held` lacks.
 */
export function mergeGrantWires(held: Uint8Array, wire: Uint8Array): Uint8Array | undefined {
  const records = new Map(
    placed(held)
      .unwrapOr([])
      .map((record) => [recordSlot(record.origin), record]),
  );
  let moved = false;
  for (const record of placed(wire).unwrapOr([])) {
    const current = records.get(recordSlot(record.origin));
    if (current !== undefined && !supersedes(record.origin, current.origin)) continue;
    records.set(recordSlot(record.origin), record);
    moved = true;
  }
  const keys = [...keyRecords(held)];
  // what it takes to believe a record goes on with it, or a device that comes later could not
  for (const record of keyRecords(wire)) {
    if (keys.some((each) => sameRecord(each, record))) continue;
    keys.push(record);
    moved = true;
  }
  return moved ? joinGrant([...records.values(), ...keys]) : undefined;
}

/** Newest mint wins, so a replayed record brings nothing back. */
export const supersedes = (next: GrantOrigin, held: GrantOrigin): boolean =>
  Temporal.Instant.compare(next.issuedAt, held.issuedAt) > 0;

export const sameRecord = (a: SignedRecord, b: SignedRecord): boolean =>
  bytesEqual(a.core, b.core) && bytesEqual(a.sig, b.sig);
