import type { ColumnName, EventUser, PeerId } from "@syncmesh/kernel";
import type { Grant, Standing } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
import { grantIn, partitionPrincipal, standingsAt } from "@syncmesh/wire";

import type { ValidationError } from "./errors.js";
import type { Author } from "./principal.js";
import type { ProbeEvent, RowLookup, StateLookup, ValidatorOptions } from "./validate.js";

import { linkedAuthor } from "./accounts.js";
import { moment, revocationKey } from "./authority.js";
import { GrantDeviceMismatch, GrantRevoked, GrantStale, NoGrant, UserForged } from "./errors.js";
import { graceMillis } from "./rules.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- the reserved revocation table's own name and column */
const AT_COLUMN = "at" as ColumnName;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** What deciding an author needs from the validator's options; a `ValidatorOptions` is one. */
export type AuthorOptions = Pick<ValidatorOptions, "getGrant" | "now" | "authority" | "accounts">;

/** Who one write is judged as. */
export interface Writer {
  /**
   * What its author was in the event's partition when it was made, then each thing they have
   * been there since: the write stands if the rules let any of them make it. The first is what a
   * refusal is told of. Holds `undefined` alone where nothing says who the author is.
   */
  readonly standings: readonly [Author | undefined, ...Author[]];
  /** The server made it for itself, naming no user: the rules of the schema's tables are the members'. */
  readonly server: boolean;
}

/**
 * Who is writing, and whether they may still write at all: a grant held, naming this device, not
 * withdrawn since it was issued, and recent enough for the instance being written to. The first
 * rungs of the ladder, together because they are one question.
 *
 * A write the server made for a user is judged as that user ({@link SyncEvent.user}), whole: the
 * role and the vouched fields are the ones the server wrote into it, never this device's reading
 * of that user's own grant. Only the server's key may name anybody.
 *
 * `getGrant: null` is ungranted mode, where no grant is asked for. It is the **only** arm
 * that reads a link, and only where `accounts` is on: a mesh with an issuer already answers
 * `owner()` across a person's devices, because the issuer mints each of their grants with the
 * same `account`. Reading a link there would let a key nobody vetted contradict a configured
 * trust anchor — so it is not out-ranked, it is never read (D21).
 */
export function checkAuthor(
  event: ProbeEvent,
  state: StateLookup,
  options: AuthorOptions,
): Result<Writer, ValidationError> {
  const { getGrant, now, authority } = options;
  const { peerId, user, partition } = event;
  const byServer = authority !== undefined && peerId === authority;
  if (user !== undefined && !byServer) return Result.err(userForged(peerId, user));
  const server = byServer && user === undefined;
  if (getGrant === null)
    return Result.ok({ standings: [ungranted(event, state, options.accounts)], server });
  const held = getGrant(peerId);
  const grant = held && grantIn(held, partition);
  if (grant === undefined)
    return Result.err(new NoGrant({ peer: peerId, message: "no grant held for this author" }));
  if (grant.device !== peerId) {
    return Result.err(
      new GrantDeviceMismatch({
        peer: peerId,
        device: grant.device,
        message: "the grant names another device",
      }),
    );
  }
  const entry = partition === undefined ? undefined : grant.entries.get(partition);
  const standing = entry ?? grant;
  const revoked = checkRevoked(event, standing, state.row);
  if (revoked.isErr()) return revoked;
  // the authority is exempt from the window it publishes. It is the peer that writes
  // `_revocations` and `_policy`, so a grace wider than its own remaining validity would lock it
  // out of the instance it governs — unable to revoke a stolen device, and unable to relax the
  // window that is stopping it. Revocation still binds it: that one is a fact about a device,
  // and an authority is not exempt from facts
  // an ended grant still binds it, as it binds everyone
  const stale =
    entry?.endedAt === undefined
      ? checkStale(event, standing, state.row, now, byServer)
      : Result.ok(undefined);
  if (stale.isErr()) return stale;
  return resolveStandings(event, grant).map((standings) => ({ standings, server }));
}

/** Who an event is judged as, once the grant behind its author is known to have been good. */
function resolveStandings(
  event: ProbeEvent,
  grant: Grant,
): Result<Writer["standings"], GrantRevoked> {
  const { user, partition } = event;
  const { entries } = grant;
  const entry = partition === undefined ? undefined : entries.get(partition);
  if (user !== undefined)
    // the server writes for nobody where its own access has ended
    return entry !== undefined && standingsAt(entry, event.hlc?.[0]).length === 0
      ? Result.err(accessEnded(event))
      : Result.ok([{ ...namedAuthor(user), entries }]);
  if (entry === undefined) return Result.ok([{ ...partitionPrincipal(grant, partition), entries }]);
  const { account } = entry;
  const [first, ...since] = standingsAt(entry, event.hlc?.[0]);
  if (first === undefined) return Result.err(accessEnded(event));
  const standing = ({ role, claims }: Standing): Author =>
    role === undefined ? { account, claims, entries } : { account, role, claims, entries };
  return Result.ok([standing(first), ...since.map(standing)]);
}

/** Who an event is judged as where no grant is asked for: whoever it names, or a link does. */
const ungranted = (
  event: ProbeEvent,
  state: StateLookup,
  accounts: boolean | undefined,
): Author | undefined => {
  if (event.user !== undefined) return namedAuthor(event.user);
  return accounts === true ? linkedAuthor(event, state) : undefined;
};

const userForged = (peer: PeerId, { id }: EventUser) =>
  new UserForged({
    peer,
    user: id,
    message: `only the server writes for somebody else, and ${peer} is not the server`,
  });

const namedAuthor = ({ id, role, claims }: EventUser): Author =>
  role === undefined ? { account: id, claims } : { account: id, role, claims };

/**
 * Whether the grant was still good *when the event was written*: not ended, and not inside the
 * grace window the instance being written to set (RFC-0016). The window itself is `graceMillis`,
 * which owns the reasoning for it.
 *
 * **A write this device is about to make is never refused because its grant has ended.** A probe
 * carries no stamp, and with no grace window it is not judged here at all: a device that nobody
 * can reach keeps working, and what it writes after the end is held by every other peer until a
 * newer grant for it arrives. A grace window is an instance asking for more than that, by name,
 * and it does bind a probe.
 *
 * **Against the event's own stamp**, for the reason `checkRevoked` gives below: read against the
 * receiving peer's clock instead, the verdict would depend on when a peer happened to validate,
 * so the author would keep a write that every peer receiving it after the boundary quarantined,
 * and the two would never agree again. That is the one failure this feature exists to cause —
 * a device goes dark and syncs its backlog late — so judging by arrival time would lose exactly
 * the legitimate work it is supposed to bound. A stamp is the author's own word, which is the
 * same residual honesty the revocation rung already accepts.
 *
 * Without a clock no grace window applies — the same shape as `getGrant: null` meaning ungranted
 * mode. A validator that cannot say when now is must not start refusing what it admitted before.
 */
function checkStale(
  event: ProbeEvent,
  grant: Pick<Grant, "expiresAt">,
  row: RowLookup,
  now: ValidatorOptions["now"],
  exempt: boolean,
): Result<void, ValidationError> {
  // a validator with no clock applies no grace window; the end of a grant needs none, because
  // it is read against the stamp the event carries
  const grace = now === undefined || exempt ? undefined : graceMillis(event.partition, row);
  const stamp = event.hlc?.[0].epochMilliseconds;
  if (stamp === undefined && (grace === undefined || now === undefined))
    return Result.ok(undefined);
  // a probe has no stamp, so it is happening now, which is the latest this event can have been written
  const at = stamp ?? now?.().epochMilliseconds ?? 0;
  if (at + (grace ?? 0) < grant.expiresAt.epochMilliseconds) return Result.ok(undefined);
  return Result.err(
    new GrantStale({
      peer: event.peerId,
      expiresAt: grant.expiresAt.toString(),
      message:
        grace === undefined
          ? "this grant had ended when the write was made: renew it"
          : `this grant is too old for ${String(event.partition)}: renew it`,
    }),
  );
}

/**
 * Whether this device's powers were withdrawn in the instance it is writing to (RFC-0016). The
 * revocation is an ordinary synced row, so this rung asks the state the validator was already
 * given — a device that has folded it refuses its own next write, and every peer that has
 * folded it refuses that device's writes too.
 *
 * Two comparisons, and both are what keep peers agreeing rather than merely refusing.
 *
 * **Against the grant's `issuedAt`.** A revocation withdraws the grants that existed when it was
 * written and says nothing about later ones, so re-issuing readmits a device with no second verb
 * to call and nothing to unwind.
 *
 * **Against the event's own stamp.** What the device wrote *before* the revocation stands. A
 * revocation that reached back would make the verdict depend on fold order — a peer that folded
 * the write first would keep it, a peer that folded the revocation first would refuse it, and
 * the two would never agree again. Judging the event by when it was written instead means every
 * peer holding both facts reaches the same answer. The residual window is the one RFC-0016 calls
 * honest: a peer that has not yet heard of the revocation admits a later write, until it does.
 */
function checkRevoked(
  event: ProbeEvent,
  grant: Pick<Grant, "issuedAt">,
  row: RowLookup,
): Result<void, ValidationError> {
  if (event.partition === undefined) return Result.ok(undefined);
  const record = row(RESERVED.revocations, revocationKey(event.partition, event.peerId));
  if (record === undefined) return Result.ok(undefined);
  const at = moment(record.get(AT_COLUMN));
  if (grant.issuedAt.epochMilliseconds > at) return Result.ok(undefined);
  // a probe has no stamp, so it is happening now, which is after any revocation already folded
  if (event.hlc !== undefined && event.hlc[0].epochMilliseconds < at) return Result.ok(undefined);
  return Result.err(accessEnded(event));
}

const accessEnded = ({ peerId, partition }: Pick<ProbeEvent, "peerId" | "partition">) =>
  new GrantRevoked({
    peer: peerId,
    partition: String(partition),
    message: `this device was revoked from ${String(partition)}`,
  });
