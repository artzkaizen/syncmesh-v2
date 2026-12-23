import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { withAbilities } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";
import { Temporal, addToInstant } from "@syncmesh/temporal";

import type { Claims } from "./claims-codec.js";
import type { GrantRecord, PastStanding, Standing } from "./grant-record.js";
import type { Grant, GrantEntry, GrantWithin, WrappedKey } from "./grant.js";
import type { Identity } from "./identity.js";

import { encodeCbor } from "./cbor.js";
import { claimsToCbor } from "./claims-codec.js";
import { joinGrant } from "./grant-bundle.js";
import { encodeGrantRecord } from "./grant-record.js";
import { bytesToHex } from "./hex.js";

/** Access asked for to every partition of one kind within another. */
export interface RequestedWithin {
  readonly partition: PartitionKey;
  readonly of: string;
  readonly role?: string | undefined;
  readonly abilities?: readonly string[] | undefined;
  /** The role held in each partition around them, by its kind. */
  readonly outer?: Readonly<Record<string, string>> | undefined;
}

export interface GrantRequest {
  readonly account: string;
  readonly device: PeerId;
  /** The role held in every partition {@link GrantRequest.roles} does not name. */
  readonly role?: string;
  /** The role held in each partition, by its key: `{ "organization:acme": "admin" }`. */
  readonly roles?: Readonly<Record<string, string>>;
  /** The abilities held in each partition, by its key: `{ "organization:acme": ["notes.read"] }`. */
  readonly abilities?: Readonly<Record<string, readonly string[]>>;
  readonly partitions: readonly PartitionKey[];
  /** Every partition of a kind within another, each with the role held in all of them. */
  readonly within?: readonly RequestedWithin[];
  /** The role held in what a partition is within, by its key: `{ "workspace:acme/design": { "organization": "admin" } }`. */
  readonly outer?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly claims?: Claims;
  /** Already wrapped to `device` with `wrapKey`; each travels in its own partition's record. */
  readonly keys?: readonly WrappedKey[];
  readonly validFor: Temporal.Duration;
  readonly now: Temporal.Instant;
  /**
   * What the device holds now. A partition it names and this request does not is ended in the
   * new grant, and a standing that changes is kept as past, so earlier writes stay valid.
   */
  readonly replaces?: Grant | undefined;
  /** When the device was withdrawn from a partition, if it was: the end is then, and not now. */
  readonly withdrawnAt?: (partition: PartitionKey) => Temporal.Instant | undefined;
  /**
   * The vouched fields a rule of the partition may read: what its past keeps of each standing. A
   * field no rule reads changes no verdict, and one that is new at every sign-in would make every
   * sign-in a standing of its own. Absent, every field is kept.
   */
  readonly reads?: (partition: PartitionKey) => ReadonlySet<string> | undefined;
}

/** A standing as the past keeps it: its role, and the fields some rule may read. */
const readable = (was: Standing, reads: ReadonlySet<string> | undefined): Claims =>
  reads === undefined
    ? was.claims
    : Object.fromEntries(Object.entries(was.claims).filter(([field]) => reads.has(field)));

const standingKey = ({ role, claims }: Standing): string =>
  bytesToHex(encodeCbor([role ?? null, claimsToCbor(claims)]));

/**
 * A past with each standing in it once, at the latest moment it was held, and without the one
 * held now. It gives the same answer about every write as the whole list does, because a write is
 * judged by what its author was then **and each thing they have been since**: a standing held
 * again later covers the writes its earlier time covered. So nothing has to be dropped, and a
 * device that hears a record late reads what one that heard each change read.
 *
 * @param past Oldest first.
 */
function foldPast(
  past: readonly PastStanding[],
  now: Standing,
  reads: ReadonlySet<string> | undefined,
): readonly PastStanding[] {
  const folded = new Map<string, PastStanding>();
  for (const each of past) {
    const was = { ...each, claims: readable(each, reads) };
    // set anew, so the list stays in the order of the moments it names
    folded.delete(standingKey(was));
    folded.set(standingKey(was), was);
  }
  folded.delete(standingKey({ ...now, claims: readable(now, reads) }));
  return [...folded.values()];
}

/**
 * The moment `entry` ended: as it says, or by a withdrawal since it was issued. Never after the
 * record that says so: a withdrawal stamped a little ahead of this clock ends it now, since no
 * device reads a record that names a time later than its own.
 */
function entryEnd(entry: GrantEntry | undefined, request: GrantRequest) {
  if (entry === undefined || entry.endedAt !== undefined) return entry?.endedAt;
  const at = request.withdrawnAt?.(entry.partition);
  if (at === undefined || Temporal.Instant.compare(at, entry.issuedAt) < 0) return undefined;
  return Temporal.Instant.compare(at, request.now) > 0 ? request.now : at;
}

const sameCover = (
  a: Pick<GrantWithin, "partition" | "of">,
  b: Pick<GrantWithin, "partition" | "of">,
): boolean => a.partition === b.partition && a.of === b.of;

/** The records one request comes to, before anything is signed. */
function grantRecords(request: GrantRequest): readonly GrantRecord[] {
  const { account, device, now, claims = {} } = request;
  const held = request.replaces?.account === account ? request.replaces.entries : undefined;
  const heldWithin = request.replaces?.account === account ? request.replaces.within : [];
  const base = { account, device, claims, issuedAt: now };
  const expiresAt = addToInstant(now, request.validFor);
  const partitions = [...new Set(request.partitions)];
  const live = partitions.map((partition) => {
    const role = request.roles?.[partition] ?? request.role;
    const vouched = withAbilities(claims, {
      abilities: request.abilities?.[partition],
      outer: request.outer?.[partition],
    });
    const standing = role === undefined ? { claims: vouched } : { claims: vouched, role };
    const entry = held?.get(partition);
    const keys = request.keys?.filter((key) => key.partition === partition);
    const was = entry && [...entry.past, { ...entry, until: entryEnd(entry, request) ?? now }];
    return {
      ...base,
      ...standing,
      expiresAt,
      scope: { kind: "partition", partition },
      past: foldPast(was ?? [], standing, request.reads?.(partition)),
      ...(keys !== undefined && { keys }),
    } satisfies GrantRecord;
  });
  const ended = [...(held?.values() ?? [])]
    .filter((entry) => entry.endedAt === undefined && !partitions.includes(entry.partition))
    .map((entry) => {
      const { partition, role } = entry;
      const past = foldPast(entry.past, entry, request.reads?.(partition));
      const end = { ...base, claims: entry.claims, expiresAt: now, past };
      const scope = { kind: "partition", partition } as const;
      const endedAt = entryEnd(entry, request) ?? now;
      return role === undefined ? { ...end, scope, endedAt } : { ...end, scope, endedAt, role };
    });
  const covering = (request.within ?? []).map((each): GrantRecord => {
    const { partition, of, role, abilities, outer } = each;
    const claimed = withAbilities(claims, { abilities, outer });
    const standing = role === undefined ? { claims: claimed } : { claims: claimed, role };
    const was = heldWithin.find((one) => sameCover(one, each));
    const past = was && [...was.past, { ...was, until: was.endedAt ?? now }];
    return {
      ...base,
      ...standing,
      expiresAt,
      scope: { kind: "within", partition, of },
      past: foldPast(past ?? [], standing, undefined),
    };
  });
  const uncovered = heldWithin
    .filter(
      (one) =>
        one.endedAt === undefined && !(request.within ?? []).some((each) => sameCover(one, each)),
    )
    .map(({ partition, of, role, claims: was, past }): GrantRecord => {
      const end = { ...base, claims: was, expiresAt: now, past, endedAt: now };
      const scope = { kind: "within", partition, of } as const;
      return role === undefined ? { ...end, scope } : { ...end, scope, role };
    });
  const own = { ...base, expiresAt, ...omitUndefined({ role: request.role }) };
  return [own, ...live, ...ended, ...covering, ...uncovered];
}

/** Mints a signed grant as wire bytes: one record per partition, and one that names none. */
export function issueGrant(issuer: Identity, request: GrantRequest): Uint8Array {
  return joinGrant(
    grantRecords(request).map((record) => {
      const core = encodeGrantRecord(record);
      return { core, sig: issuer.sign(core) };
    }),
  );
}
