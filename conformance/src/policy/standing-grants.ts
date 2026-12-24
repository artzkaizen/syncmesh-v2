/** The policy vectors' grants with a role per partition, and two whose holder's standing changed. */
import type { PartitionKey } from "@syncmesh/kernel";

import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, issueGrant, parseGrant, type Grant, type Identity } from "@syncmesh/wire";

import {
  ACME,
  AUTHORITY,
  DELTA,
  DESIGN,
  GAMMA,
  ISSUER,
  LEFT,
  LOWERED,
  MINUTE,
  NOW_MS,
  OVERSEER,
  RAISED,
  SPLIT,
  WRITER,
} from "./schema.js";

/** Access that changed half an hour ago, issued over what it was: a role per partition, by key. */
const changed = (
  who: Identity,
  account: string,
  before: Readonly<Record<string, string>>,
  since: Readonly<Record<string, string>>,
) => {
  const issue = (roles: Readonly<Record<string, string>>, ago: number, replaces?: Grant) =>
    issueGrant(ISSUER, {
      account,
      device: who.peerId,
      // SAFETY: every name a case here uses is a partition key of the fixtures'
      partitions: Object.keys(roles) as PartitionKey[],
      roles,
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: Temporal.Instant.fromEpochMilliseconds(NOW_MS - ago * MINUTE),
      replaces,
    });
  const first = parseGrant(issue(before, 50), ISSUER.peerId).unwrap();
  return bytesToHex(issue(since, 30, first));
};

/** Grants with a role per partition, and two whose holder's standing changed. */
export const standingGrants: readonly string[] = [
  bytesToHex(
    issueGrant(ISSUER, {
      account: "acct_split",
      device: SPLIT.peerId,
      partitions: [ACME, GAMMA],
      roles: { [ACME]: "admin", [GAMMA]: "member" },
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: Temporal.Instant.fromEpochMilliseconds(NOW_MS - 50 * MINUTE),
    }),
  ),
  changed(LOWERED, "acct_lowered", { [ACME]: "admin" }, { [ACME]: "member" }),
  changed(RAISED, "acct_raised", { [ACME]: "member" }, { [ACME]: "admin" }),
  // the server's own access ended in one partition, where it writes for nobody since
  changed(AUTHORITY, "acct_authority", { [DELTA]: "admin" }, {}),
  changed(LEFT, "acct_left", { [ACME]: "member", [GAMMA]: "member" }, { [GAMMA]: "member" }),
  bytesToHex(
    issueGrant(ISSUER, {
      account: "acct_overseer",
      device: OVERSEER.peerId,
      partitions: [ACME],
      role: "admin",
      within: [{ partition: ACME, of: "workspace", role: "admin", outer: { org: "admin" } }],
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: Temporal.Instant.fromEpochMilliseconds(NOW_MS - 50 * MINUTE),
    }),
  ),
  bytesToHex(
    issueGrant(ISSUER, {
      account: "acct_writer",
      device: WRITER.peerId,
      partitions: [ACME, DESIGN],
      role: "member",
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: Temporal.Instant.fromEpochMilliseconds(NOW_MS - 50 * MINUTE),
    }),
  ),
];
