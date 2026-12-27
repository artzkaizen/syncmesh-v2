import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { parsePartitionKey, parsePeerId } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Claims } from "./claims-codec.js";

import { isSafeNonNegative, isString } from "./cbor-guards.js";
import { encodeCbor, type CborKey, type CborValue } from "./cbor.js";
import { claimsFromCbor, claimsToCbor } from "./claims-codec.js";
import { bytesToHex, hexToBytes } from "./hex.js";

/** What somebody was in one partition: the role they held, and what the server vouched for. */
export interface Standing {
  readonly role?: string;
  readonly claims: Claims;
}

/** A standing somebody no longer has, and the moment they stopped having it. */
export interface PastStanding extends Standing {
  readonly until: Temporal.Instant;
}

/**
 * What one record of a device's access is about: a partition by its exact key, or every
 * partition of one kind within another (plan/api-redesign.md, 15.8), the ones made since
 * included. A record of a form a build does not know is skipped, and the records beside it stand.
 */
export type GrantScope =
  | { readonly kind: "partition"; readonly partition: PartitionKey }
  | {
      readonly kind: "within";
      /** The partition around them: `organization:acme`. */
      readonly partition: PartitionKey;
      /** Which kind inside it: `workspace`. */
      readonly of: string;
    };

/** One partition's content key for one epoch, sealed to the grant's device. */
export interface RecordKey {
  readonly epoch: number;
  readonly wrapped: Uint8Array;
}

/**
 * One signed record of a device's access. Each is signed on its own, so a device is handed the
 * ones about partitions it is in, and checks them without learning that there are others.
 */
export interface GrantRecord extends Standing {
  readonly account: string;
  readonly device: PeerId;
  /** Absent on the record that says whose the device is and names no partition. */
  readonly scope?: GrantScope;
  readonly issuedAt: Temporal.Instant;
  readonly expiresAt: Temporal.Instant;
  /**
   * What the holder was here before, oldest first. A write is judged by the standing its author
   * had when it was made, so a changed role strands nothing written under the earlier one.
   */
  readonly past?: readonly PastStanding[];
  /** When the holder's access here ended; absent while it has not. */
  readonly endedAt?: Temporal.Instant;
  readonly keys?: readonly RecordKey[];
}

export class MalformedGrant extends TaggedError("MalformedGrant")<{ message: string }> {}

/** The version of a record's core. A core with another is not read. */
export const GRANT_VERSION = 2;

/** Record core map keys, frozen by `grant-vectors.json`. */
const KEY = {
  v: 0,
  account: 1,
  device: 2,
  role: 3,
  scope: 4,
  issuedAt: 5,
  expiresAt: 6,
  claims: 7,
  keys: 8,
  past: 9,
  endedAt: 10,
} as const;

/** The forms a scope takes, as its first element says: `[0, "organization:acme"]`, `[1, "organization:acme", "workspace"]`. */
const SCOPE = { partition: 0, within: 1 } as const;

/** The core bytes one record's signature covers. */
export function encodeGrantRecord(record: GrantRecord): Uint8Array {
  const core = new Map<CborKey, CborValue>([
    [KEY.v, GRANT_VERSION],
    [KEY.account, record.account],
    [KEY.device, hexToBytes(record.device).unwrap()],
    [KEY.issuedAt, record.issuedAt.epochMilliseconds],
    [KEY.expiresAt, record.expiresAt.epochMilliseconds],
    [KEY.claims, claimsToCbor(record.claims)],
  ]);
  if (record.role !== undefined) core.set(KEY.role, record.role);
  if (record.scope !== undefined)
    core.set(KEY.scope, [
      SCOPE[record.scope.kind],
      record.scope.partition,
      ...(record.scope.kind === "within" ? [record.scope.of] : []),
    ]);
  if (record.keys !== undefined && record.keys.length > 0)
    core.set(
      KEY.keys,
      record.keys.map((key): CborValue => [key.epoch, key.wrapped]),
    );
  if (record.past !== undefined && record.past.length > 0)
    core.set(
      KEY.past,
      record.past.map(({ until, role, claims }): CborValue => [
        until.epochMilliseconds,
        role ?? null,
        claimsToCbor(claims),
      ]),
    );
  if (record.endedAt !== undefined) core.set(KEY.endedAt, record.endedAt.epochMilliseconds);
  return encodeCbor(core);
}

const malformed = (message: string) => Result.err(new MalformedGrant({ message }));
const reported = (error: { readonly message: string }) =>
  new MalformedGrant({ message: error.message });
const instant = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms);

const deviceFrom = (value: CborValue | undefined): Result<PeerId, MalformedGrant> =>
  value instanceof Uint8Array
    ? parsePeerId(bytesToHex(value)).mapError(reported)
    : malformed("device is not bytes");

/** Which record of which device a core is, and when it was minted: enough to order two of them. */
export interface GrantRecordOrigin {
  readonly device: PeerId;
  readonly issuedAt: Temporal.Instant;
  readonly scope?: GrantScope;
}

/** A record's {@link GrantRecordOrigin}, read from its core without judging the rest of it. */
export function decodeRecordOrigin(core: CborValue): Result<GrantRecordOrigin, MalformedGrant> {
  if (!(core instanceof Map)) return malformed("core is not a map");
  if (core.get(KEY.v) !== GRANT_VERSION) return malformed("unsupported version");
  const issuedAt = core.get(KEY.issuedAt);
  if (!isSafeNonNegative(issuedAt)) return malformed("issuedAt is not epoch ms");
  return Result.gen(function* () {
    const device = yield* deviceFrom(core.get(KEY.device));
    const scope = yield* decodeScope(core.get(KEY.scope));
    const origin = { device, issuedAt: instant(issuedAt) };
    return Result.ok(scope === undefined ? origin : { ...origin, scope });
  });
}

/** Decodes one record's core. Judges neither its signature nor whether it has ended. */
export function decodeGrantRecord(core: CborValue): Result<GrantRecord, MalformedGrant> {
  if (!(core instanceof Map)) return malformed("core is not a map");
  if (core.get(KEY.v) !== GRANT_VERSION) return malformed("unsupported version");
  const account = core.get(KEY.account);
  const role = core.get(KEY.role);
  const issuedAt = core.get(KEY.issuedAt);
  const expiresAt = core.get(KEY.expiresAt);
  const endedAt = core.get(KEY.endedAt);
  if (!isString(account) || account.length === 0) return malformed("account is not text");
  if (role !== undefined && !isString(role)) return malformed("role is not text");
  if (!isSafeNonNegative(issuedAt) || !isSafeNonNegative(expiresAt) || issuedAt > expiresAt)
    return malformed("validity window is not two ordered epoch ms");
  if (endedAt !== undefined && (!isSafeNonNegative(endedAt) || endedAt > issuedAt))
    return malformed("endedAt is not an epoch ms before the record was issued");
  return Result.gen(function* () {
    const device = yield* deviceFrom(core.get(KEY.device));
    const scope = yield* decodeScope(core.get(KEY.scope));
    const keys = yield* decodeKeys(core.get(KEY.keys));
    const past = yield* decodePast(core.get(KEY.past), endedAt ?? issuedAt);
    const claims = yield* claimsFromCbor(core.get(KEY.claims)).mapError(reported);
    return Result.ok({
      account,
      device,
      issuedAt: instant(issuedAt),
      expiresAt: instant(expiresAt),
      claims,
      ...(role !== undefined && { role }),
      ...(scope !== undefined && { scope }),
      ...(keys.length > 0 && { keys }),
      ...(past.length > 0 && { past }),
      ...(endedAt !== undefined && { endedAt: instant(endedAt) }),
    });
  });
}

function decodeScope(value: CborValue | undefined): Result<GrantScope | undefined, MalformedGrant> {
  if (value === undefined) return Result.ok(undefined);
  if (!Array.isArray(value)) return malformed("this build does not read the scope");
  const [form, partition, of] = value;
  const exact = form === SCOPE.partition && value.length === 2;
  if (!exact && !(form === SCOPE.within && value.length === 3))
    return malformed("this build does not read the scope");
  if (!isString(partition)) return malformed("partition is not text");
  return parsePartitionKey(partition)
    .mapError(reported)
    .andThen((key): Result<GrantScope, MalformedGrant> => {
      if (exact) return Result.ok({ kind: "partition", partition: key });
      return isString(of) && of !== ""
        ? Result.ok({ kind: "within", partition: key, of })
        : malformed("the kind of partition within is not text");
    });
}

/** `[[epoch, wrapped], …]`, or nothing: what a record of an unsealed partition carries. */
function decodeKeys(value: CborValue | undefined): Result<RecordKey[], MalformedGrant> {
  const keys: RecordKey[] = [];
  if (value === undefined) return Result.ok(keys);
  if (!Array.isArray(value)) return malformed("keys is not a list");
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) return malformed("a key is not a pair");
    const [epoch, wrapped] = entry;
    if (!isSafeNonNegative(epoch)) return malformed("a key's epoch is not a count");
    if (!(wrapped instanceof Uint8Array)) return malformed("a wrapped key is not bytes");
    keys.push({ epoch, wrapped });
  }
  return Result.ok(keys);
}

/** `[[until, role or null, claims], …]`, oldest first and none after `end`. */
function decodePast(
  value: CborValue | undefined,
  end: number,
): Result<PastStanding[], MalformedGrant> {
  const past: PastStanding[] = [];
  if (value === undefined) return Result.ok(past);
  if (!Array.isArray(value)) return malformed("past is not a list");
  let last = 0;
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 3) return malformed("a past standing is short");
    const [until, role, claims] = entry;
    if (!isSafeNonNegative(until) || until < last || until > end)
      return malformed("past standings are not in order");
    if (role !== null && !isString(role)) return malformed("role is not text");
    const known = claimsFromCbor(claims);
    if (known.isErr()) return Result.err(reported(known.error));
    past.push({ until: instant(until), claims: known.value, ...(role !== null && { role }) });
    last = until;
  }
  return Result.ok(past);
}
