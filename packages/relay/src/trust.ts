import type { PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { parsePartitionKey, topPartition } from "@syncmesh/kernel";
import { Temporal, addToInstant } from "@syncmesh/temporal";
import { grantFrame } from "@syncmesh/transport";
import { BadSignature, grantAt, openGrant } from "@syncmesh/wire";

import type { RoomState } from "./state.js";

/**
 * What a grant-gated room trusts (D40): public keys only. The room verifies grants against these
 * and serves each socket the partitions its grant names; it holds no private key, mints nothing,
 * and reads no payload — the partition is in the clear in every event core, which is all the
 * narrowing needs.
 *
 * @example
 * ```ts
 * startRelay({ posture: { trust: { issuers: [authority.peerId] }, announce: false } });
 * ```
 */
export interface RoomTrust {
  /** The issuers whose grants admit a device. One is the usual number; a key rotation needs two. */
  readonly issuers: readonly PeerId[];
  /** How long past `expiresAt` a grant still admits, for a device renewing late. Default none. */
  readonly grace?: Temporal.Duration;
  /** How long a joiner has to present a grant before it is refused as `ungranted`. Default 5 s. */
  readonly wait?: Temporal.Duration;
}

/** The refusal codes a gated room speaks, each frozen in `relay-vectors.json`. */
export const UNGRANTED = "ungranted";
export const REVOKED = "revoked";
export const REGRANTED = "regranted";

export const UNGRANTED_MESSAGE = "no grant from an issuer this room trusts names this device";
export const REVOKED_MESSAGE = "this device's grant no longer covers what it was served";
export const REGRANTED_MESSAGE = "this device was granted more; join again to be served it";

const DEFAULT_WAIT = Temporal.Duration.from({ seconds: 5 });

export const grantWait = (trust: RoomTrust): Temporal.Duration => trust.wait ?? DEFAULT_WAIT;

/** A grant a gated room admitted: what it says, and the bytes of the records that verified. */
export interface AdmittedGrant {
  readonly grant: Grant;
  readonly wire: Uint8Array;
}

/** What a wire the room holds was found to say: its signatures are checked once. */
const opened = new WeakMap<Uint8Array, Map<string, AdmittedGrant>>();

/**
 * The records of a grant's wire the room's issuers signed, or `undefined` when they signed none.
 * Expiry is judged `grace` earlier than now, so a grant inside its grace still reads as live.
 */
function verified(room: RoomState, wire: Uint8Array): AdmittedGrant | undefined {
  const trust = room.trust;
  if (trust === undefined) return undefined;
  const judged =
    trust.grace === undefined ? room.now() : addToInstant(room.now(), trust.grace.negated());
  // read as this room reads it: access to every workspace of an organization is access to this one
  const slice = room.store.shared?.room ?? "";
  const known = opened.get(wire) ?? new Map<string, AdmittedGrant>();
  const here = parsePartitionKey(slice).map((partition) => [partition]);
  const held =
    known.get(slice) ?? openGrant(wire, trust.issuers, here.unwrapOr([])).unwrapOr(undefined);
  if (held === undefined) return undefined;
  opened.set(wire, known.set(slice, held));
  const grant = grantAt(held.grant, judged);
  return grant && { grant, wire: held.wire };
}

/** The grant this room holds for a device, verified, or `undefined` when it holds none that is. */
export function entitlement(room: RoomState, device: PeerId): Grant | undefined {
  const wire = room.grants.wire(device);
  const grant = wire === undefined ? undefined : verified(room, wire)?.grant;
  return grant?.device === device ? grant : undefined;
}

/** Whether a grant has run out by the room's clock, grace included. */
export function lapsed(room: RoomState, grant: Grant): boolean {
  const grace = room.trust?.grace;
  const until = grace === undefined ? grant.expiresAt : addToInstant(grant.expiresAt, grace);
  return Temporal.Instant.compare(room.now(), until) > 0;
}

/** Whether two grants name the same partitions, in any order. */
export const sameSet = (a: readonly PartitionKey[], b: readonly PartitionKey[]): boolean =>
  a.length === b.length && a.every((p) => b.includes(p));

/**
 * A grant for `device` just entered the room's cache: hang up on its socket if what it may read
 * changed (D40). Narrower, or gone, is `revoked`; wider is `regranted`. Both are non-fatal — the
 * device re-joins and the join is the one place that decides what a socket is served, so there
 * is no second code path that re-filters a live socket in place.
 */
export function reconsider(room: RoomState, device: PeerId): void {
  const client = room.clients.get(device);
  if (client?.granted === undefined) return;
  const grant = entitlement(room, device);
  if (grant === undefined) {
    client.refuse(REVOKED, REVOKED_MESSAGE);
    return;
  }
  if (sameSet(grant.partitions, client.granted.partitions)) return;
  const narrowed = client.granted.partitions.some((p) => !grant.partitions.includes(p));
  if (narrowed) client.refuse(REVOKED, REVOKED_MESSAGE);
  else client.refuse(REGRANTED, REGRANTED_MESSAGE);
}

/** Whether a grant is this room's to keep: always, but in one organization's slice of a shared log. */
const namesRoom = (room: RoomState, grant: Grant): boolean => {
  const slice = room.store.shared?.room;
  if (slice === undefined || grant.entries.size === 0) return true;
  // one its device's access ended in as well: what it wrote there is judged by what it was then
  return [...grant.entries.keys()].some((partition) => topPartition(partition) === slice);
};

/**
 * One grant arriving at the room, from a socket or another instance: whether to pass it on. One
 * it admits is offered to every held join, so a device is seated the moment its ticket arrives.
 *
 * A gated room caches only records that verify against its issuers. The cache keeps the newest
 * record of each partition per device, and reads the mint time without a signature check — so an
 * ungated cache lets anyone evict a device's real record with a forged core stamped later. Where
 * that record is the ticket, that eviction is a revocation anyone could send. An ungated room
 * keeps today's rule: it forwards what it cannot judge.
 *
 * A room that is one organization's slice of a server's log keeps only the grants that name it:
 * the server's own seat hands every grant it issues to every room it sits in, and a room pages
 * what it keeps to each joiner, so a grant of another organization's device kept here would
 * name that device to this one's (plan/api-redesign.md, 15.1 T3).
 */
export function admitGrant(room: RoomState, wire: Uint8Array): boolean {
  return takeGrant(room, wire) !== undefined;
}

/**
 * {@link admitGrant}, answering what it admitted: in a gated room everything it now holds of the
 * device, `true` in an open one, which verifies nothing. `undefined` when it does not pass it on.
 */
export function takeGrant(room: RoomState, wire: Uint8Array): AdmittedGrant | true | undefined {
  if (room.trust === undefined) return room.grants.admit(wire) ? true : undefined;
  const arrived = verified(room, wire);
  if (arrived === undefined || !namesRoom(room, arrived.grant)) return undefined;
  if (!room.grants.admit(arrived.wire)) return undefined;
  const { device } = arrived.grant;
  reconsider(room, device);
  // a join waiting on its ticket: this grant may be it, whichever socket or instance carried it
  for (const offer of room.held) offer();
  const held = room.grants.wire(device);
  return held === undefined ? undefined : { grant: arrived.grant, wire: held };
}

/**
 * Hands an admitted grant to the seats it is for: the frame as it came to every seat in an open
 * room, and in a gated one what each seat's {@link AccessView} says it is handed of it.
 */
export function forwardGrant(
  room: RoomState,
  frame: Uint8Array,
  admitted: AdmittedGrant | true,
  except?: PeerId,
): void {
  for (const client of room.clients.values()) {
    if (client.peer === except) continue;
    if (admitted === true || client.access === undefined) {
      client.sender.send(frame);
      continue;
    }
    const cut = client.access.takes(admitted.grant.device, admitted.wire);
    if (cut !== undefined) client.sender.send(grantFrame(cut));
  }
}

/**
 * Why a blank is not this room's to take, or `undefined` for one it takes and for any event
 * that is no blank. A blank's signature is its signer's, whoever that is: it is believed from
 * the holder of the room's log, or from a key the room admits devices by, and a room with
 * neither takes none. Anything less and a member could rule out another member's next write.
 */
export const forgedBlank = (room: RoomState, event: SyncEvent): BadSignature | undefined => {
  const signer = event.blank?.signer;
  if (signer === undefined) return undefined;
  if (room.store.shared?.holder === signer || room.trust?.issuers.includes(signer) === true)
    return undefined;
  return new BadSignature({
    message: `a blank for ${event.id} is signed by ${signer}, which is no key holder this room trusts`,
  });
};
