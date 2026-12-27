import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Grant, GrantEntry, GrantRegistry } from "@syncmesh/wire";

import { DEFAULT_MAX_DRIFT } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";
import { MAX_TIMER_MS, durationMs, Temporal } from "@syncmesh/temporal";
import { grantIn, verifyGrant, equalClaims } from "@syncmesh/wire";

import type { Engine } from "./engine.js";

import { revokedAt, rowKey } from "./authority.js";
import { graceMillis } from "./rules.js";

const drift = durationMs(DEFAULT_MAX_DRIFT);

/** The same trust anchors and clock used by the local validator. */
export interface WorkspaceAuthority {
  readonly engine: Engine;
  readonly grants: GrantRegistry;
  readonly issuer: PeerId;
  readonly authority: PeerId;
  readonly now?: () => Temporal.Instant;
}

/** A live decision for one partition. Equivalent renewals can extend its deadline. */
export interface AccessLease {
  /** The latest equivalent grant accepted by this lease. */
  readonly grant: Grant;
  /** Exclusive expiry, including the partition’s early cutoff for non-authorities. */
  readonly until: Temporal.Instant;
  /** Returns the first applicable denial. An equivalent replacement preserves this lease. */
  readonly failure: () =>
    | "grant"
    | "expired"
    | "policy"
    | "revoked"
    | "forgotten"
    | "narrowed"
    | undefined;
  /** Recheck signed rights, expiry, policy and the latest withdrawal. */
  readonly current: () => boolean;
  /** Invalidate once on loss of access. Return the listener and timer cleanup. */
  readonly subscribe: (invalidate: () => void) => () => void;
}

/** What a grant gives in one partition now; `undefined` once it has ended there. */
export const liveEntry = (grant: Grant, partition: PartitionKey): GrantEntry | undefined => {
  const { partitions, entries } = grantIn(grant, partition);
  return partitions.includes(partition) ? entries.get(partition) : undefined;
};

const sameRights = (fresh: GrantEntry, held: GrantEntry): boolean =>
  fresh.account === held.account &&
  fresh.role === held.role &&
  equalClaims(fresh.claims, held.claims);

/** Present access only. Historical writes still go through checkAuthor at their own stamp. */
export function workspaceAccess(
  source: WorkspaceAuthority,
  partition: PartitionKey,
  device: PeerId,
): AccessLease | undefined {
  const { engine, grants, issuer, authority, now = () => Temporal.Now.instant() } = source;
  let wire = grants.wire(device);
  if (!wire) return;
  const first = verifyGrant(wire, issuer, now()).unwrapOr(undefined);
  const issued = first && liveEntry(first, partition);
  if (!first || !issued || first.device !== device) return;
  let grant = first;
  let held = issued;
  const policy = () => engine.state().get(RESERVED.policy)?.get(rowKey(partition));
  const initial = policy();
  const grace = device === authority ? 0 : (graceMillis(partition, engine.row) ?? 0);
  const deadline = (entry: GrantEntry) =>
    entry.expiresAt.subtract({ milliseconds: Math.max(0, grace) });
  let until = deadline(held);
  /** Takes another wire for the device as this lease's, when it gives here what the held one does. */
  const renewed = (
    next: Uint8Array,
    instant: Temporal.Instant,
  ): "grant" | "narrowed" | undefined => {
    const fresh = verifyGrant(next, issuer, instant).unwrapOr(undefined);
    const entry = fresh && liveEntry(fresh, partition);
    if (!fresh) return "grant";
    if (!entry) return "narrowed";
    const time = instant.epochMilliseconds;
    if (
      !sameRights(entry, held) ||
      entry.issuedAt.epochMilliseconds > time + drift ||
      entry.issuedAt.epochMilliseconds < held.issuedAt.epochMilliseconds ||
      time >= deadline(entry).epochMilliseconds
    )
      return "grant";
    grant = fresh;
    held = entry;
    wire = next;
    until = deadline(entry);
    return undefined;
  };
  const failure: AccessLease["failure"] = () => {
    const instant = now();
    const time = instant.epochMilliseconds;
    if (time + drift < held.issuedAt.epochMilliseconds) return "grant";
    if (time >= until.epochMilliseconds) return "expired";
    if (policy() !== initial) return "policy";
    const at = revokedAt(engine, partition, device);
    // A reissue can arrive ahead of the cutoff on catch-up. Only a new generation
    // may use that reissue to cross a gap in rights.
    if (at && issued.issuedAt.epochMilliseconds <= at.epochMilliseconds) return "revoked";
    const next = grants.wire(device);
    if (!next) return "forgotten";
    return next === wire ? undefined : renewed(next, instant);
  };
  const current = () => failure() === undefined;
  if (!current()) return;
  return {
    get grant() {
      return grant;
    },
    get until() {
      return until;
    },
    current,
    failure,
    subscribe(invalidate) {
      let timer: ReturnType<typeof setTimeout>;
      let done = false;
      const check = () => {
        if (done || current()) return;
        done = true;
        invalidate();
      };
      const expire = () => {
        check();
        if (!done)
          timer = setTimeout(
            expire,
            Math.min(MAX_TIMER_MS, Math.max(1, until.epochMilliseconds - now().epochMilliseconds)),
          );
      };
      const off = [
        engine.onFoldBatch((batch) => {
          if (batch.writeTables.has(RESERVED.revocations) || batch.writeTables.has(RESERVED.policy))
            check();
        }),
        grants.onForgotten((peer) => {
          if (peer === device) check();
        }),
        grants.onRegistered((next) => {
          if (next.device === device) {
            clearTimeout(timer);
            expire();
          }
        }),
      ];
      expire();
      return () => {
        done = true;
        clearTimeout(timer);
        for (const stop of off) stop();
      };
    },
  };
}
