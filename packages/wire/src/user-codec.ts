import type { EventUser } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { CborValue } from "./cbor.js";

import { isString } from "./cbor-guards.js";
import { claimsFromCbor, claimsToCbor } from "./claims-codec.js";
import { malformed, MalformedEvent } from "./malformed-event.js";

/** Key 14 as it travels: `[id, role or null, claims]`. */
export const userToCbor = ({ id, role, claims }: EventUser): CborValue => [
  id,
  role ?? null,
  claimsToCbor(claims),
];

/**
 * Key 14 as this build reads it, whole or not at all. Unlike the readings beside it, a value in
 * any other form refuses the event: read as absent, a write made for a user would be judged as
 * one the server made for itself, which the members' rules do not bind.
 */
export function userFromCbor(
  value: CborValue | undefined,
): Result<EventUser | undefined, MalformedEvent> {
  if (value === undefined) return Result.ok(undefined);
  if (!Array.isArray(value) || value.length !== 3)
    return malformed("the user is not [id, role, claims]");
  const [id, role, claims] = value;
  if (!isString(id) || id.length === 0) return malformed("the user's id is not text");
  if (role !== null && !isString(role)) return malformed("the user's role is not text");
  return claimsFromCbor(claims)
    .mapError((error) => new MalformedEvent({ message: error.message }))
    .map((known) =>
      role === null || role === undefined ? { id, claims: known } : { id, role, claims: known },
    );
}
