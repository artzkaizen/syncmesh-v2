import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { omitUndefined } from "@syncmesh/result";
import { Temporal, addToInstant } from "@syncmesh/temporal";

import type { Claims } from "./claims-codec.js";
import type { GrantRecord, PastStanding, Standing } from "./grant-record.js";
import type { Grant, GrantEntry, WrappedKey } from "./grant.js";
import type { Identity } from "./identity.js";

import { equalClaims } from "./claims-codec.js";
import { joinGrant } from "./grant-bundle.js";
import { encodeGrantRecord } from "./grant-record.js";

export interface GrantRequest {
  readonly account: string;
  readonly device: PeerId;
  /** The role held in every partition {@link GrantRequest.roles} does not name. */
  readonly role?: string;
  /** The role held in each partition, by its key: `{ "organization:acme": "admin" }`. */
  readonly roles?: Readonly<Record<string, string>>;
  readonly partitions: readonly PartitionKey[];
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
}

/** How many past standings a record keeps. A write older than all of them is judged by the oldest. */
export const MAX_PAST = 32;

/** The past a new record of `entry`'s partition carries, when it gives `next` from `now`. */
function pastBefore(
  entry: GrantEntry | undefined,
  next: Standing,
  end: Temporal.Instant | undefined,
  now: Temporal.Instant,
): readonly PastStanding[] {
  if (entry === undefined) return [];
  const { role, claims, past } = entry;
  if (end === undefined && role === next.role && equalClaims(claims, next.claims)) return past;
  const was = { until: end ?? now, claims };
  return [...past, role === undefined ? was : { ...was, role }].slice(-MAX_PAST);
}

/** The moment `entry` ended: as it says, or by a withdrawal since it was issued. */
function entryEnd(entry: GrantEntry | undefined, request: GrantRequest) {
  if (entry === undefined || entry.endedAt !== undefined) return entry?.endedAt;
  const at = request.withdrawnAt?.(entry.partition);
  return at !== undefined && Temporal.Instant.compare(at, entry.issuedAt) >= 0 ? at : undefined;
}

/** The records one request comes to, before anything is signed. */
function grantRecords(request: GrantRequest): readonly GrantRecord[] {
  const { account, device, now, claims = {} } = request;
  const held = request.replaces?.account === account ? request.replaces.entries : undefined;
  const base = { account, device, claims, issuedAt: now };
  const expiresAt = addToInstant(now, request.validFor);
  const partitions = [...new Set(request.partitions)];
  const live = partitions.map((partition) => {
    const role = request.roles?.[partition] ?? request.role;
    const standing = role === undefined ? { claims } : { claims, role };
    const entry = held?.get(partition);
    const keys = request.keys?.filter((key) => key.partition === partition);
    return {
      ...base,
      ...standing,
      expiresAt,
      scope: { kind: "partition", partition },
      past: pastBefore(entry, standing, entryEnd(entry, request), now),
      ...(keys !== undefined && { keys }),
    } satisfies GrantRecord;
  });
  const ended = [...(held?.values() ?? [])]
    .filter((entry) => entry.endedAt === undefined && !partitions.includes(entry.partition))
    .map((entry) => {
      const { partition, past, role } = entry;
      const end = { ...base, claims: entry.claims, expiresAt: now, past };
      const scope = { kind: "partition", partition } as const;
      const endedAt = entryEnd(entry, request) ?? now;
      return role === undefined ? { ...end, scope, endedAt } : { ...end, scope, endedAt, role };
    });
  const own = { ...base, expiresAt, ...omitUndefined({ role: request.role }) };
  return [own, ...live, ...ended];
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
