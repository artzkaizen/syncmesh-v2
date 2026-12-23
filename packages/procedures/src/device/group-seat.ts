import type { Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { Temporal } from "@syncmesh/temporal";

import type { AccessSchema } from "../access/choice.js";
import type { GroupRecord } from "./group-record.js";
import type { InviteOptions } from "./group-types.js";
import type { SharedAccess } from "./shared-key.js";

import { personalKey } from "../access/choice.js";
import { asError } from "../errors.js";

export type OpenMesh = Pick<Mesh, "grants" | "auth" | "transports" | "engine">;

/** How long the access a group signs is good for. */
export const LIFETIME = Temporal.Duration.from({ hours: 24 * 30 });

export const IN_NONE =
  "This device is in no group yet: start one with client.access.create, or take an invite with client.access.accept.";

/** What a device's place in a group is asked through. */
export interface GroupSeat {
  readonly schema: AccessSchema;
  readonly shared: SharedAccess | undefined;
  readonly clock: () => Temporal.Instant;
  readonly record: () => GroupRecord | undefined;
  readonly mesh: () => OpenMesh | undefined;
  /** Takes a place in a group, kept across restarts, and resolves once this device acts in it. */
  readonly enter: (
    record: GroupRecord,
    vouched?: InviteOptions<string>["user"],
  ) => Promise<ResultType<GroupRecord, Error>>;
}

/** Whoever is to be signed for: their account, their device's key, and what they are. */
interface Signed {
  readonly account: string;
  readonly device: PeerId;
  readonly role: string | undefined;
  readonly user?: InviteOptions<string>["user"];
}

/** Signs one device's access to a group, and to what is that person's own. */
export const signMember = (
  { schema }: Pick<GroupSeat, "schema">,
  on: OpenMesh,
  { partition, id }: Pick<GroupRecord, "partition" | "id">,
  { account, device, role, user }: Signed,
): ResultType<Uint8Array, Error> => {
  const own = personalKey(schema, account);
  const key = `${partition}:${id}`;
  return on.grants
    .issue({
      account,
      device,
      partitions: [key, ...(own === undefined ? [] : [own])],
      roles: role === undefined ? {} : { [key]: role },
      validFor: LIFETIME,
      ...(user !== undefined && { claims: user }),
    })
    .mapError(asError);
};
