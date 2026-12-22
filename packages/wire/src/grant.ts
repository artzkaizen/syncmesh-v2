import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { partitionKind } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Claims } from "./claims-codec.js";

import { decodeCbor, type MalformedCbor } from "./cbor-decode.js";
import { joinGrant, splitGrant, type SignedRecord } from "./grant-bundle.js";
import {
  decodeGrantRecord,
  type GrantRecord,
  type MalformedGrant,
  type PastStanding,
  type Standing,
} from "./grant-record.js";
import { hexToBytes } from "./hex.js";
import { verify } from "./identity.js";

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
  /** The partitions the device is in now: every entry that has not ended. */
  readonly partitions: readonly PartitionKey[];
  readonly entries: ReadonlyMap<PartitionKey, GrantEntry>;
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

/** One record, if one of `issuers` signed exactly its bytes. */
export function verifyRecord(
  { core, sig }: SignedRecord,
  issuers: readonly PeerId[],
): Result<GrantRecord, GrantError> {
  if (!issuers.some((issuer) => verify(core, sig, hexToBytes(issuer).unwrap())))
    return Result.err(
      new BadGrantSignature({
        message: "signature does not cover the received core, or is not the issuer's",
      }),
    );
  return decodeCbor(core).andThen(decodeGrantRecord);
}

const isPersonal = (partition: PartitionKey): boolean => partitionKind(partition) === "user";

const latest = (instants: readonly Temporal.Instant[]): Temporal.Instant | undefined =>
  [...instants].sort((a, b) => Temporal.Instant.compare(a, b)).at(-1);

/** What a device's records say together: one entry per partition, and the newest word on the rest. */
export function createGrant(records: readonly [GrantRecord, ...GrantRecord[]]): Grant {
  const newest = records.reduce((a, b) =>
    Temporal.Instant.compare(b.issuedAt, a.issuedAt) > 0 ? b : a,
  );
  const own = records.find((record) => record.scope === undefined);
  const entries = new Map<PartitionKey, GrantEntry>();
  for (const { scope, past = [], keys: _keys, device: _device, ...entry } of records)
    if (scope !== undefined)
      entries.set(scope.partition, { ...entry, past, partition: scope.partition });
  const live = [...entries.values()].filter((entry) => entry.endedAt === undefined);
  // a person's own partition declares no roles, so it says nothing about which one they hold
  const shared = live.filter((entry) => !isPersonal(entry.partition));
  const role = (shared[0] ?? newest).role;
  const keys = records.flatMap(({ scope, keys: held = [] }) =>
    scope === undefined ? [] : held.map((key) => ({ partition: scope.partition, ...key })),
  );
  return {
    account: newest.account,
    device: newest.device,
    partitions: live.map((entry) => entry.partition),
    roles: Object.fromEntries(
      live.flatMap(({ partition, role: held }) => (held === undefined ? [] : [[partition, held]])),
    ),
    entries,
    issuedAt: newest.issuedAt,
    expiresAt: own?.expiresAt ?? latest(records.map((each) => each.expiresAt)) ?? newest.expiresAt,
    claims: newest.claims,
    ...(keys.length > 0 && { keys }),
    ...(role !== undefined && shared.every((entry) => entry.role === role) && { role }),
  };
}

/**
 * Decodes a grant and keeps the records the issuer signed. A record that does not verify, or
 * whose form this build does not know, is left out and the rest stand; with none left the first
 * failure is the answer. It does not ask whether the grant is still good: one that has ended is
 * still what a write made while it was good is judged by. Never throws.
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
 */
export function openGrant(
  wire: Uint8Array,
  issuer: PeerId | readonly PeerId[],
): Result<{ readonly grant: Grant; readonly wire: Uint8Array }, GrantError> {
  const issuers = [issuer].flat();
  return splitGrant(wire).andThen((signed) => {
    const read = signed.map((record) => ({ record, verified: verifyRecord(record, issuers) }));
    return keepVerified(read.map(({ verified }) => verified)).map((records) => {
      const kept = read.filter(
        ({ verified }) => verified.isOk() && records.includes(verified.value),
      );
      const whole = kept.length === read.length;
      return {
        grant: createGrant(records),
        wire: whole ? wire : joinGrant(kept.map(({ record }) => record)),
      };
    });
  });
}

/** The records that verified, of the first one's device alone, or why none did. */
export function keepVerified(
  verified: readonly Result<GrantRecord, GrantError>[],
): Result<readonly [GrantRecord, ...GrantRecord[]], GrantError> {
  const records = verified.flatMap((each) => each.map((record) => [record]).unwrapOr([]));
  const [first, ...rest] = records;
  if (first === undefined)
    return Result.err(
      verified.find((each) => each.isErr())?.error ??
        new BadGrantSignature({ message: "the grant holds no record" }),
    );
  return Result.ok([first, ...rest.filter((record) => sameHolder(record, first))]);
}

export const sameHolder = (a: GrantRecord, b: GrantRecord): boolean =>
  a.device === b.device && a.account === b.account;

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
