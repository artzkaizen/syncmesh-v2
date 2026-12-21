import type { Principal } from "@syncmesh/engine";
import type { JsonValue } from "@syncmesh/kernel";

import type { ActivePartitions } from "./acting.js";

/**
 * Who is calling, as the host's own sign-in established it: what a grant would say about the
 * session. A caller reaches the server with a session, never a device key, so the host vouches
 * for the role the way an issuer vouches in a grant.
 *
 * @example
 * await server.call("notes.list", { orgId }, {
 *   caller: { account: session.userId, role: "member", partitions: [`org:${orgId}`] },
 * });
 */
export interface Caller {
  readonly account: string;
  /** Holds only inside {@link Caller.partitions}; absent, the caller has no role anywhere. */
  readonly role?: string;
  /** Facts the host vouches for, read by `claimHas`-style rules. */
  readonly claims?: Readonly<Record<string, JsonValue>>;
  /** The instances the role holds in — `"org:acme"`. A call about any other is made with no role. */
  readonly partitions?: readonly string[];
  /**
   * The role held in each partition, by its key: `{ "organization:acme": "admin" }`. Where a
   * partition is named here, this is the caller's role in it, whatever {@link Caller.role} says.
   */
  readonly roles?: Readonly<Record<string, string>>;
  /**
   * Which partition of each kind the session is working in: `{ organizationId: "acme" }`. A call
   * that passes no id for its partition is about the one named here.
   */
  readonly active?: ActivePartitions;
}

/** No account and no role: what a call is judged as when the host named no caller. */
const NOBODY = { account: "", claims: {} } satisfies Principal;

/**
 * The principal the schema's rules are judged for when `caller` asks about `scope`: its role
 * inside the partitions it was given, no role outside them, and nobody when there is no caller.
 */
export const callerPrincipal = (
  caller: Caller | undefined,
  scope: string | undefined,
): Principal => {
  if (caller === undefined) return NOBODY;
  const known = { account: caller.account, claims: caller.claims ?? {} };
  const named = scope === undefined ? undefined : caller.roles?.[scope];
  if (named !== undefined) return { ...known, role: named };
  const holds =
    caller.role !== undefined && scope !== undefined && caller.partitions?.includes(scope) === true;
  return holds ? { ...known, role: caller.role } : known;
};
