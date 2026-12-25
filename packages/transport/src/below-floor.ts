import type { Cursors, Engine } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { belowFloor, higherFloor } from "@syncmesh/engine";

import type { Rejoins } from "./rejoin.js";

/**
 * Per author, the sender's floor this device is below: its contiguous cursor `c` is under the
 * floor `f` the sender claims (at `c = f` it already holds everything removed).
 *
 * A floor entry above the sender's own cursor for that author is ignored — a peer cannot have
 * removed events it does not hold — and so is this device's own author: a peer that removed this
 * device's own events below its cursor is holding what this device lost, which is not a question
 * state answers.
 *
 * @example
 * belowPeerFloor(self, new Map([[a, 1]]), new Map([[a, 9]]), new Map([[a, 5]])) // Map { a => 5 }
 */
export function belowPeerFloor(
  self: PeerId,
  ours: Cursors,
  theirs: Cursors,
  floor: Cursors,
): ReadonlyMap<PeerId, SeqNum> {
  const below = new Map<PeerId, SeqNum>();
  for (const [author, seq] of floor) {
    if (author === self || seq > (theirs.get(author) ?? 0)) continue;
    if ((ours.get(author) ?? 0) < seq) below.set(author, seq);
  }
  return below;
}

/**
 * Per author, in the floor's order, the floor a relay's `retention` refusal names that a join
 * sending `ours` is still below (gaps U30, U37). Unlike {@link belowPeerFloor} every author counts,
 * this device's own included: the room trimmed it and refused the join for it. Empty means the next
 * join would be served, and the link dials.
 *
 * @example
 * belowRelayFloor(new Map([[a, 1], [b, 7]]), new Map([[a, 5], [b, 6]])) // Map { a => 5 }
 */
export function belowRelayFloor(ours: Cursors, floor: Cursors): ReadonlyMap<PeerId, SeqNum> {
  return belowFloor(ours, floor);
}

/** Why a device below a peer's floor is still there, as a stable cause. */
export type BelowFloorReason =
  /** The mesh has no `trust`: nothing can vouch for the state, so nothing was asked until accepted. */
  | "untrusted"
  /** `trust` is set and the state arrived without a certificate from it: rows merged, nothing adopted. */
  | "unvouched"
  /** An install completed and some authors are still below: withheld tables, a scoped sender, doc columns. */
  | "incomplete"
  /** Three sessions asked and no install completed (the link dropped, or the state was refused). */
  | "unanswered"
  /**
   * The floor came through a relay, from a peer this device has no link of its own to ask: a
   * relay carries cursors and events, never state (gaps U52).
   */
  | "relayed";

/** A device below a peer's compaction floor, and what is known about why (D46). */
export interface BelowPeerFloor {
  readonly peer: PeerId;
  /** Per author this device is below, the floor the peer claimed. */
  readonly floor: Cursors;
  /** A provisional snapshot's missing positions, including any other authors, requiring separate consent. */
  readonly offered?: Cursors;
  readonly reason: BelowFloorReason;
  readonly message: string;
}

/**
 * A device a relay refused with `retention`: its join's cursors were below the floor the room
 * had trimmed to, so the room has no history to page it (gaps U30). A relay folds nothing and
 * serves no state, so the way out is state from a peer that folds — a peer link's own rejoin, or
 * `$recovery.rebuild` — and the link does not dial that room again until this device's next join
 * would be at or above the floor, or something wakes it (`Transport.wake`).
 */
export interface BelowRelayFloor {
  /** The relay transport's name; one issue is kept per name, so give each relay its own. */
  readonly relay: string;
  /** Per author this device's join was below, the floor the room said it had trimmed to. */
  readonly floor: Cursors;
  readonly reason: "retention";
  readonly message: string;
}

/** What {@link BelowInstalledFloor} says to a person. */
export const REBUILT =
  "this device's state was rebuilt from its log without rows a snapshot install had brought (its state file was deleted, unreadable, or new under a changed schema): they come back from peers like a new device's, or $recovery.rebuild asks for state now";

/**
 * A device whose state was rebuilt from its log without rows a snapshot install had brought: the
 * state file was deleted, could not be read, or is a new one under a changed schema (gaps U33).
 * The log keeps every event it was sent, so the rebuild is whole above the install's floor and
 * lacks what lies under it. The way back is the one a new device takes: a peer's events, or its
 * state when it compacted (D46), or `$recovery.rebuild`; the issue clears once the coverage is
 * back at the floor.
 */
export interface BelowInstalledFloor {
  /** Per author this device's coverage is below, the floor its own install had left. */
  readonly floor: Cursors;
  readonly reason: "rebuilt";
  readonly message: string;
}

/**
 * Below a floor, whichever side said so: a peer's cursors frame (D46), a relay's `retention`
 * refusal (gaps U30), or this device's own install, lost with its state (gaps U33). `reason`
 * tells them apart.
 */
export type BelowFloor = BelowPeerFloor | BelowRelayFloor | BelowInstalledFloor;

/** Exclude this device's own run, including when a peer claims to hold a later position. */
export function offeredPositions(
  self: PeerId,
  ours: Cursors,
  floor: Cursors,
  at?: Cursors,
): Cursors | undefined {
  if (at === undefined || belowFloor(at, floor).size > 0) return undefined;
  return belowPeerFloor(self, ours, at, at);
}

/** Per author named by `cap`, the lower of `at` and `cap`; an author either leaves out is dropped. */
export const boundedPositions = (at: Cursors, cap: ReadonlyMap<PeerId, number>): Cursors => {
  const bounded = new Map<PeerId, SeqNum>();
  for (const [author, limit] of cap) {
    const claimed = at.get(author) ?? 0;
    // SAFETY: the lower of two sequence numbers is one of them
    const capped = (claimed < limit ? claimed : limit) as SeqNum;
    if (capped > 0) bounded.set(author, capped);
  }
  return bounded;
};

const samePositions = (a: Cursors, b: Cursors) =>
  a.size === b.size && [...a].every(([author, seq]) => b.get(author) === seq);

/** Adopting part of a changed snapshot can leave an owner-checked delete impossible to replay. */
export function offerChanged(engine: Engine, approved: Cursors | undefined, at: Cursors) {
  if (approved === undefined) return true;
  const ours = engine.coverage().synced;
  const missing = (positions: Cursors) => belowPeerFloor(engine.peerId, ours, positions, positions);
  return !samePositions(missing(approved), missing(at));
}

/** A late answer may cover an earlier floor. Keep any newer claim visible for fresh consent. */
export const outstanding = (ours: Cursors, floor: Cursors, prior?: BelowPeerFloor) =>
  belowFloor(ours, prior === undefined ? floor : higherFloor(prior.floor, floor));

/** After an incomplete install, only the operator can ask again on this link. */
export function refreshStopped(
  peer: PeerId,
  below: Cursors,
  prior: BelowPeerFloor | undefined,
  ours: () => Cursors,
  raise: (peer: PeerId, floor: Cursors, reason: BelowFloorReason, ours: () => Cursors) => void,
): void {
  const next = outstanding(ours(), below, prior);
  if (prior === undefined || belowFloor(prior.floor, next).size > 0)
    raise(peer, next, prior?.reason ?? "incomplete", ours);
}

export const MESSAGES = {
  untrusted:
    "this mesh has no trust anchor, so nothing can vouch for that peer's state; accept it to take the state and adopt up to its floor",
  unvouched:
    "the peer's state carried no certificate this device trusts: its rows merged, the coverage did not move",
  incomplete:
    "the peer's state did not cover these authors up to its floor (withheld tables, a scope it does not hold, or document columns)",
  unanswered: "asked for state in three sessions and no install completed",
  relayed:
    "this peer's floor reached this device through a relay, which carries no state, and no link of this device's own reaches the peer: take state from a peer link to it (accept it to adopt up to its floor once one opens) or $recovery.rebuild",
} satisfies Record<BelowFloorReason, string>;

export const RETENTION =
  "the relay has trimmed its history below these cursors and refused the join: take state from a peer that folds (a peer link, or $recovery.rebuild); the link dials that room again once this device holds the floor, or when it is woken";

interface Approval {
  readonly floor: Cursors;
  readonly through: Cursors;
  readonly exact: boolean;
}

export const floorKey = (peer: PeerId, floor: Cursors): string =>
  `${peer}|${[...floor]
    .map(([author, seq]) => `${author}:${seq}`)
    .sort()
    .join(",")}`;

/** Floor-only consent follows the remaining gaps. Extra positions require an explicit offer. */
export function adoptionCap(below: Cursors, approval?: Approval): Cursors {
  if (approval === undefined) return below;
  const cap = new Map(approval.through);
  for (const author of approval.floor.keys()) if (!below.has(author)) cap.delete(author);
  return cap;
}

/** One operator decision survives reconnection until the approved request is answered. */
export function approvals(
  raised: ReadonlyMap<PeerId, { issue: BelowPeerFloor; ours: () => Cursors }>,
  inflight: ReadonlyMap<string, boolean>,
  clear: (peer: PeerId) => void,
) {
  /**
   * Floors the app accepted unvouched, per peer. A floor some of whose authors have since caught
   * up some other way is still the floor accepted for the rest, so it is matched per author.
   */
  const accepted = new Map<PeerId, Approval>();
  /** Whether the app accepted every author of `below` at the floor it names. */
  const consented = (peer: PeerId, below: Cursors): boolean => {
    const floor = accepted.get(peer)?.floor;
    return floor !== undefined && [...below].every(([author, seq]) => floor.get(author) === seq);
  };
  /** Open sessions per peer, each able to send an accepted request now. */
  const live = new Map<PeerId, Set<(floor: Cursors) => void>>();

  const accept: Rejoins["accept"] = (peer, through) => {
    const held = raised.get(peer);
    if (held === undefined || belowFloor(held.ours(), held.issue.floor).size === 0) {
      clear(peer);
      return "nothing-to-accept";
    }
    const { floor, offered } = held.issue;
    if (through !== undefined && (offered === undefined || !samePositions(offered, through)))
      return "nothing-to-accept";
    if (inflight.get(floorKey(peer, floor)) === true) return "requested";
    accepted.set(peer, {
      floor: new Map(floor),
      through: new Map(through === undefined ? floor : offered),
      exact: through !== undefined,
    });
    // the issue stays until an install answers it: accepting is not yet being caught up
    const sessions = live.get(peer);
    const first = sessions === undefined ? undefined : [...sessions][0];
    if (first === undefined) return "deferred";
    first(floor);
    return "requested";
  };
  return { accepted, consented, live, accept };
}
