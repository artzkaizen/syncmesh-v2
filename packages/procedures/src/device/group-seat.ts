import type { Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Identity } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { AccessSchema } from "../access/choice.js";
import type { GroupRows } from "../data/group-bytes.js";
import type { GroupRecord, rememberGroup } from "./group-record.js";
import type { GroupStanding } from "./group-standing.js";
import type { Group, GroupRequest, VouchedFields } from "./group-types.js";
import type { SharedAccess } from "./shared-key.js";

import { personalKey } from "../access/choice.js";
import { asError } from "../errors.js";
import { refused } from "./group-types.js";

export type OpenMesh = Pick<
  Mesh,
  "grants" | "auth" | "transports" | "engine" | "requestGrant" | "docs"
>;

/** Reads what a device holds of one partition. */
export type GroupReading = (
  mesh: OpenMesh,
  partition: string,
) => Promise<ResultType<Pick<GroupRows, "tables" | "documents">, Error>>;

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
  /** What this device believes of its group as its copy is open; `undefined` in none, or in one that shares a key. */
  readonly standing: () => GroupStanding | undefined;
  readonly mesh: () => OpenMesh | undefined;
  /** Every row of the group's partition on this device; absent on one with no database. */
  readonly read?: GroupReading | undefined;
  /** This install's own key: what a device signs with that no invite brought another. */
  readonly self: () => Promise<Identity>;
  /** Takes a place in a group, kept across restarts, and resolves once this device acts in it. */
  readonly enter: (
    record: GroupRecord,
    vouched?: VouchedFields,
  ) => Promise<ResultType<GroupRecord, Error>>;
  readonly requests: () => ReadonlyMap<PeerId, GroupRequest>;
  readonly heard: ReturnType<typeof rememberGroup>["heard"];
  readonly subscribe: (listener: () => void) => () => void;
  /** Asks the devices in reach to let this one in; resolves with the place it was given. */
  readonly ask: (partition: string, name: string) => Promise<ResultType<GroupRecord, Error>>;
  /** Asks the owners in reach to let this device in again. */
  readonly askAgain: (name: string) => void;
}

/** A group this device owns, with what doing anything about it takes. */
export interface OwnedGroup {
  readonly record: GroupRecord;
  readonly mesh: OpenMesh;
  readonly standing: GroupStanding;
  /** The group's partition, as the engine names it. */
  readonly about: string;
}

/** The group and its mesh, or why this device may not do what only an owner does. */
export const ownedBy = (seat: GroupSeat, group?: Pick<Group, "id" | "name">) => {
  const [record, mesh, standing] = [seat.record(), seat.mesh(), seat.standing()];
  if (record === undefined || mesh === undefined || standing === undefined) return refused(IN_NONE);
  if (group !== undefined && group.id !== record.id)
    return refused(`this device is in ${record.name}, and not in ${group.name}`);
  return standing.mine === undefined
    ? refused(`only an owner of ${record.name} does that, from a phone that has a key of its own`)
    : Result.ok({
        record,
        mesh,
        standing,
        about: `${record.partition}:${record.id}`,
      } satisfies OwnedGroup);
};

/** Why nobody in a partition of this kind can be given that role; `undefined` where somebody can. */
export const oddRole = (
  schema: AccessSchema,
  partition: string,
  role: string | undefined,
): string | undefined => {
  const { names } = schema.kindRoles(partition);
  return names.length === 0 || (role !== undefined && names.includes(role))
    ? undefined
    : `${String(role)} is no role of ${partition}`;
};

/** Whoever is to be signed for: their account, their device's key, and what they are. */
interface Signed {
  readonly account: string;
  readonly device: PeerId;
  readonly role: string | undefined;
  readonly user?: VouchedFields | undefined;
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
