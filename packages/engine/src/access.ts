import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Grant, GrantRegistry } from "@syncmesh/wire";

import { DEFAULT_MAX_DRIFT } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";
import { MAX_TIMER_MS, durationMs, Temporal } from "@syncmesh/temporal";
import { verifyGrant, equalClaims } from "@syncmesh/wire";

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

function sameRights(fresh: Grant, grant: Grant, partition: PartitionKey) {
  return (
    fresh.device === grant.device &&
    fresh.partitions.includes(partition) &&
    fresh.account === grant.account &&
    fresh.role === grant.role &&
    equalClaims(fresh.claims, grant.claims)
  );
}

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
  if (!first || first.device !== device || !first.partitions.includes(partition)) return;
  let grant = first;
  const policy = () => engine.state().get(RESERVED.policy)?.get(rowKey(partition));
  const initial = policy();
  const grace = device === authority ? 0 : (graceMillis(partition, engine.row) ?? 0);
  const deadline = (g: Grant) => g.expiresAt.subtract({ milliseconds: Math.max(0, grace) });
  let until = deadline(grant);
  const failure: AccessLease["failure"] = () => {
    const instant = now();
    const time = instant.epochMilliseconds;
    if (time + drift < grant.issuedAt.epochMilliseconds) return "grant";
    if (time >= until.epochMilliseconds) return "expired";
    if (policy() !== initial) return "policy";
    const at = revokedAt(engine, partition, device);
    // A reissue can arrive ahead of the cutoff on catch-up. Only a new generation
    // may use that reissue to cross a gap in rights.
    if (at && first.issuedAt.epochMilliseconds <= at.epochMilliseconds) return "revoked";
    const next = grants.wire(device);
    if (!next) return "forgotten";
    if (next !== wire) {
      const fresh = verifyGrant(next, issuer, instant).unwrapOr(undefined);
      if (
        !fresh ||
        !sameRights(fresh, grant, partition) ||
        fresh.issuedAt.epochMilliseconds > time + drift ||
        fresh.issuedAt.epochMilliseconds <= grant.issuedAt.epochMilliseconds ||
        time >= deadline(fresh).epochMilliseconds
      )
        return fresh && !fresh.partitions.includes(partition) ? "narrowed" : "grant";
      grant = fresh;
      wire = next;
      until = deadline(fresh);
    }
    return undefined;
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
