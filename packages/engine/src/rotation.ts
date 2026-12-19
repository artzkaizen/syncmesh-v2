import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { ProbeEvent } from "./validate.js";

import { GrantRevoked } from "./errors.js";

/** An authority this mesh trusted before its key was rotated, up to the last event it wrote then. */
export interface RetiredAuthority {
  readonly peer: PeerId;
  /** The sequence number of its last event before the rotation: everything after it is refused. */
  readonly through: SeqNum;
}

/**
 * The authority an event is judged against: the configured one, or, for a retired authority's
 * own history, the retired key. Anything a retired key signs after `through`, or unnumbered, is
 * `GrantRevoked` — judged by sequence number, never by stamp, which is the author's own word.
 */
export function resolveAuthority(
  event: ProbeEvent,
  authority: PeerId | undefined,
  retired: readonly RetiredAuthority[] | undefined,
): Result<PeerId | undefined, GrantRevoked> {
  const rotated = retired?.find((r) => r.peer === event.peerId);
  if (rotated === undefined) return Result.ok(authority);
  if (event.seqNum !== undefined && event.seqNum <= rotated.through) return Result.ok(rotated.peer);
  return Result.err(
    new GrantRevoked({
      peer: event.peerId,
      partition: event.partition ?? "",
      message: "a retired authority writes nothing after its key was rotated",
    }),
  );
}
