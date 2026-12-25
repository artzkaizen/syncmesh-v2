import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { Result, TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Claims } from "./claims-codec.js";

import { decodeCbor, type MalformedCbor } from "./cbor-decode.js";
import { joinGrant, splitGrant, type SignedRecord } from "./grant-bundle.js";
import { createGrant, isPersonal, standingRecords } from "./grant-read.js";
import {
  decodeGrantRecord,
  type GrantRecord,
  type MalformedGrant,
  type PastStanding,
  type Standing,
} from "./grant-record.js";
import { bytesEqual, bytesToHex, hexToBytes } from "./hex.js";
import { verify } from "./identity.js";
import { isKeyRecord } from "./key-fields.js";

export { createGrant, grantIn, standingRecords } from "./grant-read.js";

/** What a grant says about its device in one partition. */
export interface GrantEntry extends Standing {
  readonly partition: PartitionKey;
  readonly account: string;
  readonly issuedAt: Temporal.Instant;
  readonly expiresAt: Temporal.Instant;
  /** What the holder was here before, oldest first. */
  readonly past: readonly PastStanding[];
  /** When the holder's access here ended. The entry stays: earlier writes are judged by it. */
  readonly endedAt?: Temporal.Instant;
}

/** What a grant says about its device in every partition of one kind within another. */
export interface GrantWithin extends GrantEntry {
  /** The kind of partition covered: `workspace`. `partition` is the one around them. */
  readonly of: string;
}

/**
 * What is held of one device's access: whose it is, and an entry per partition with the role held
 * there (plan/api-redesign.md, E3). It is read from separately signed records, so two devices can
 * hold different parts of one device's access, and each part verifies by itself.
 */
export interface Grant {
  readonly account: string;
  readonly device: PeerId;
  /**
   * The role held in every partition named here, where it is one role. Absent when the roles
   * differ: `partitionPrincipal` answers for one partition.
   */
  readonly role?: string;
  /** The role held in each partition the device is in now, by its key. */
  readonly roles: Readonly<Record<string, string>>;
  /** The abilities held in each partition the device is in now, by its key; absent where none are named. */
  readonly abilities: Readonly<Record<string, readonly string[]>>;
  /** The partitions the device is in now: every entry that has not ended. */
  readonly partitions: readonly PartitionKey[];
  /** The ones a record names: every partition but those only {@link Grant.within} covers. */
  readonly named: readonly PartitionKey[];
  /** The role held in each partition around one the device is in, by its key and then by kind. */
  readonly outer: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly entries: ReadonlyMap<PartitionKey, GrantEntry>;
  /**
   * Every partition of a kind within another, held at once: an admin's access to each workspace
   * of an organization, the ones made since included. A partition one of these covers is among
   * {@link Grant.partitions} and {@link Grant.entries} from the moment this device opens it.
   */
  readonly within: readonly GrantWithin[];
  /** When the newest record was minted, and how long it holds. */
  readonly issuedAt: Temporal.Instant;
  readonly expiresAt: Temporal.Instant;
  /** Free-form facts the issuing server vouches for; `allow` rules read them. */
  readonly claims: Claims;
  /** Content keys for the sealed partitions this grant admits, each wrapped to its device. */
  readonly keys?: readonly WrappedKey[];
}

/**
 * One partition's content key for one epoch, sealed to a grant's device. A list of these rather
 * than one per partition: after a rotation a device needs the newest epoch to write under and
 * the older ones to read what it already carries.
 */
export interface WrappedKey {
  readonly partition: PartitionKey;
  readonly epoch: number;
  readonly wrapped: Uint8Array;
}

/** No record verifies: the signature covers other bytes, or is not the issuer's. */
export class BadGrantSignature extends TaggedError("BadGrantSignature")<{ message: string }> {}
export class GrantExpired extends TaggedError("GrantExpired")<{
  expiresAt: Temporal.Instant;
  message: string;
}> {}

export type GrantError = MalformedCbor | MalformedGrant | BadGrantSignature | GrantExpired;

/** The most verified records remembered: a server's own access has one per organization it serves. */
const MOST_PROVEN = 8192;

/** Records found signed, by their signature, the longest unused first: what one was found to say, and by whose key. */
const proven = new Map<
  string,
  { readonly core: Uint8Array; readonly issuer: PeerId; readonly record: GrantRecord }
>();

/**
 * One record, if one of `issuers` signed exactly its bytes. The same bytes under the same key are
 * checked once, however many rooms of a process they are handed to.
 */
export function verifyRecord(
  { core, sig }: SignedRecord,
  issuers: readonly PeerId[],
): Result<GrantRecord, GrantError> {
  const signature = bytesToHex(sig);
  const known = proven.get(signature);
  if (known !== undefined && issuers.includes(known.issuer) && bytesEqual(known.core, core)) {
    proven.delete(signature);
    proven.set(signature, known);
    return Result.ok(known.record);
  }
  const signer = issuers.find((issuer) => verify(core, sig, hexToBytes(issuer).unwrap()));
  if (signer === undefined)
    return Result.err(
      new BadGrantSignature({
        message: "signature does not cover the received core, or is not the issuer's",
      }),
    );
  return decodeCbor(core)
    .andThen(decodeGrantRecord)
    .tap((record) => {
      proven.set(signature, { core: core.slice(), issuer: signer, record });
      const oldest = proven.size > MOST_PROVEN ? proven.keys().next().value : undefined;
      if (oldest !== undefined) proven.delete(oldest);
    });
}

/**
 * Decodes a grant and keeps the records the issuer signed. A record that does not verify, or
 * whose form this build does not know, is left out and the rest stand; with none left the first
 * failure is the answer. Records of two accounts read as {@link standingRecords} says. It does not
 * ask whether the grant is still good: one that has ended is still what a write made while it was
 * good is judged by. Never throws.
 *
 * @param issuer Whose signature is believed: one key, or each of several across a rotation.
 */
export const parseGrant = (
  wire: Uint8Array,
  issuer: PeerId | readonly PeerId[],
): Result<Grant, GrantError> => openGrant(wire, issuer).map(({ grant }) => grant);

/**
 * {@link parseGrant}, beside the bytes of the records that verified and no others: what a hop that
 * keeps and forwards grants may keep, since a record beside them that nobody signed could name a
 * later time and take a real one's place.
 *
 * @param opened Partitions the reader works in, for access that covers one without naming it.
 */
export function openGrant(
  wire: Uint8Array,
  issuer: PeerId | readonly PeerId[],
  opened: Iterable<PartitionKey> = [],
): Result<{ readonly grant: Grant; readonly wire: Uint8Array }, GrantError> {
  const issuers = [issuer].flat();
  return splitGrant(wire).andThen((all) => {
    // what is said of the server's keys goes on beside them: each device checks it by itself
    const keys = all.filter(isKeyRecord);
    const signed = all.filter((record) => !isKeyRecord(record));
    const read = signed.map((record) => ({ record, verified: verifyRecord(record, issuers) }));
    return keepVerified(read.map(({ verified }) => verified)).map((records) => {
      const kept = read.filter(
        ({ verified }) => verified.isOk() && records.includes(verified.value),
      );
      const whole = kept.length === read.length;
      return {
        grant: createGrant(records, opened),
        wire: whole ? wire : joinGrant([...kept.map(({ record }) => record), ...keys]),
      };
    });
  });
}

/** The records of the first one's device that verified and stand, or why none did. */
export function keepVerified(
  verified: readonly Result<GrantRecord, GrantError>[],
): Result<readonly [GrantRecord, ...GrantRecord[]], GrantError> {
  const read = verified.flatMap((each) => each.map((record) => [record]).unwrapOr([]));
  const ofDevice = read.filter(({ device }) => device === read[0]?.device);
  const [first, ...rest] = standingRecords(ofDevice.map((record) => ({ record })));
  return first === undefined
    ? Result.err(
        verified.find((each) => each.isErr())?.error ??
          new BadGrantSignature({ message: "the grant holds no record" }),
      )
    : Result.ok([first.record, ...rest.map(({ record }) => record)]);
}

/**
 * The first record of `wire` the issuer signed that cannot be read, if there is one: what an
 * issuer asks of a grant it just made, since a device leaves such a record out and goes on
 * reading the one before it.
 */
export function unreadRecord(wire: Uint8Array, issuer: PeerId): GrantError | undefined {
  const read = splitGrant(wire).map((signed) =>
    signed.map((record) => verifyRecord(record, [issuer])),
  );
  return read.isErr() ? read.error : read.value.find((each) => each.isErr())?.error;
}

/** The grant as it holds at `now`: without the partitions whose record has ended, or `undefined`. */
export function grantAt(grant: Grant, now: Temporal.Instant): Grant | undefined {
  if (Temporal.Instant.compare(now, grant.expiresAt) > 0) return undefined;
  const partitions = grant.partitions.filter((partition) => {
    const entry = grant.entries.get(partition);
    return entry !== undefined && Temporal.Instant.compare(now, entry.expiresAt) <= 0;
  });
  return partitions.length === grant.partitions.length ? grant : { ...grant, partitions };
}

/** {@link parseGrant}, and the grant has not ended: expiry is judged against the caller's `now`. Never throws. */
export function verifyGrant(
  wire: Uint8Array,
  issuer: PeerId | readonly PeerId[],
  now: Temporal.Instant,
): Result<Grant, GrantError> {
  return parseGrant(wire, issuer).andThen((grant) => {
    const live = grantAt(grant, now);
    if (live !== undefined) return Result.ok(live);
    const { expiresAt } = grant;
    return Result.err(
      new GrantExpired({ expiresAt, message: `expired at ${expiresAt.toString()}` }),
    );
  });
}

/** What an entry's holder was when a write was made: the standing then, then each one since. */
export function standingsAt(
  entry: GrantEntry,
  at: Temporal.Instant | undefined,
): readonly Standing[] {
  const before = (until: Temporal.Instant): boolean =>
    at !== undefined && Temporal.Instant.compare(at, until) < 0;
  const last = entry.endedAt === undefined || before(entry.endedAt) ? [entry] : [];
  return [...entry.past.filter(({ until }) => before(until)), ...last];
}

/** Who a grant's holder is in one partition: the role held there, and none where they have no access. */
export function partitionPrincipal(
  grant: Grant,
  partition: PartitionKey | undefined,
): Pick<Grant, "account" | "claims" | "role"> {
  const entry = partition === undefined ? undefined : grant.entries.get(partition);
  // what is in no partition, and what is a person's own, needs no entry to be theirs to write
  const own = partition === undefined || (entry === undefined && isPersonal(partition));
  const { account, claims } = entry ?? grant;
  const role = own ? grant.role : entry?.endedAt === undefined ? entry?.role : undefined;
  return role === undefined ? { account, claims } : { account, claims, role };
}
