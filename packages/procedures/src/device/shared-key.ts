import type { Membership, PartitionRef } from "@syncmesh/schema";
import type { Identity } from "@syncmesh/wire";

import { panic } from "@syncmesh/result";
import { createIdentity, sha256 } from "@syncmesh/wire";

/** What `sharedKey(…)` returns: how every device of a closed group is let in. */
export interface SharedAccess {
  readonly kind: "shared-key";
  /** The one key every device of the group holds, made from the secret. */
  readonly signs: Identity;
  /** The group, and the role each device has in it. */
  readonly membership: PartitionRef & Pick<Membership, "role" | "abilities">;
}

/** The fewest characters a secret may have: it is all that keeps a stranger out. */
const SHORTEST = 16;

/**
 * Access for a closed group where everyone is equal and there is no server: a family, a crew, a
 * kiosk fleet. Every device given the same secret is in, with the role named.
 *
 * Nobody can remove one device; to shut one out, change the secret on all the others. Nobody can
 * erase, move a row to another group, or refuse a write for good either, because every device
 * holds the same key. A device's `user.id` is its own and a rule can rely on it; a name it gives
 * itself is vouched for by nobody.
 *
 * @param secret At least 16 characters, the same on every device. Whoever has it is in.
 *
 * @example
 * createClient({
 *   schema, procedures, transports: [ble(), lan()],
 *   access: sharedKey(secret, { partition: organization.membership("crew-7", "member") }),
 * });
 */
export function sharedKey(
  secret: string,
  { partition }: { readonly partition: Membership },
): SharedAccess {
  if (secret.length < SHORTEST)
    panic(`sharedKey: the secret has ${String(secret.length)} characters, and needs at least 16`);
  const seed = sha256(new TextEncoder().encode(`syncmesh/shared-key\n${secret}`));
  return {
    kind: "shared-key",
    signs: createIdentity(seed).unwrap(),
    membership: partition,
  };
}
