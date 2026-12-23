import type { Principal } from "@syncmesh/engine";
import type { JsonValue } from "@syncmesh/kernel";

import { belongsTo, principalWithin } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";

import type { ActivePartitions } from "./acting.js";

import { NotAllowed, SignedOut } from "./errors.js";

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
  /** The partitions the caller belongs to, `"org:acme"`. A call about any other is refused. */
  readonly partitions?: readonly string[];
  /**
   * The role held in each partition, by its key: `{ "organization:acme": "admin" }`. Where a
   * partition is named here, this is the caller's role in it, whatever {@link Caller.role} says.
   */
  readonly roles?: Readonly<Record<string, string>>;
  /** The abilities held in each partition, by its key: `{ "organization:acme": ["notes.delete"] }`. */
  readonly abilities?: Readonly<Record<string, readonly string[]>>;
  /** The role held in what each partition is within, by its key and then by kind. */
  readonly outer?: Principal["outer"];
  /** What is held in every partition of a kind within another. */
  readonly within?: Principal["within"];
  /**
   * Which partition of each kind the session is working in: `{ organizationId: "acme" }`. A call
   * that passes no id for its partition is about the one named here.
   */
  readonly active?: ActivePartitions;
  /** The server calling itself, from its own code. Never taken from a request. */
  readonly itself?: true;
}

/** No account and no role: what a call is judged as when the host named no caller. */
const NOBODY = { account: "", claims: {} } satisfies Principal;

/**
 * The principal the schema's rules are judged for when `caller` asks about `scope`: its role
 * inside the partitions it was given, no role outside them, whether it belongs there, and nobody
 * when there is no caller.
 */
export const callerPrincipal = (
  caller: Caller | undefined,
  scope: string | undefined,
): Principal => {
  if (caller === undefined) return NOBODY;
  const { account, role, roles, partitions = [], claims = {} } = caller;
  const known = { account, claims };
  if (scope === undefined) return { ...known, partitions };
  const { abilities, outer, within } = caller;
  const whole = { ...known, partitions, ...omitUndefined({ roles, abilities, outer, within }) };
  if (!belongsTo(whole, scope)) return { ...known, partitions: [] };
  const held = principalWithin({ ...whole, roles: roles ?? {} }, scope);
  const everywhere = partitions.includes(scope) ? role : undefined;
  return omitUndefined({ ...held, role: held.role ?? everywhere, partitions: [scope] });
};

/**
 * Why whoever a call is made as may not make one about `scope`, and `undefined` where they may:
 * nobody is signed in, or they do not belong to the partition. What they may do inside it is the
 * rules' to say; that they are in it at all is settled before a body runs, because a rule that
 * asks no role says nothing about it.
 */
export function outsiderRefusal(
  principal: Principal,
  scope: string | undefined,
): SignedOut | NotAllowed | undefined {
  if (belongsTo(principal, scope)) return undefined;
  return principal.account === ""
    ? new SignedOut({
        message:
          "nobody is signed in, and this call is about a partition, which only its members use",
      })
    : new NotAllowed({
        rule: "belongs to this partition",
        message: `${principal.account} does not belong to ${String(scope)}, which this call is about`,
      });
}
