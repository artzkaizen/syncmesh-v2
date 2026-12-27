import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { isWithdrawn } from "@syncmesh/engine";
import { MAX_TIMER_MS, Temporal, durationMs } from "@syncmesh/temporal";

import type { GroupRecord } from "./group-record.js";
import type { GroupSeat, OpenMesh } from "./group-seat.js";
import type { GroupStanding } from "./group-standing.js";
import type { VouchedFields } from "./group-types.js";

import { topRole } from "../access/choice.js";
import { LIFETIME, signMember } from "./group-seat.js";

/** Access is signed again once this little of it is left, and looked at this often. */
const DUE_WITHIN = Temporal.Duration.from({ hours: 24 * 15 });
const LOOK_EVERY = Temporal.Duration.from({ hours: 1 });

/** Where a device is as its copy opens: its place in an owned group, or in one that shares a key. */
export interface GroupPlace extends Pick<GroupSeat, "schema" | "shared"> {
  readonly record: GroupRecord | undefined;
  readonly standing: GroupStanding | undefined;
  /** What an owner says of themselves, for the access they sign their own device. */
  readonly vouched: VouchedFields | undefined;
}

/** Signs a device's access again as it stands. */
export const renewMember = (mesh: OpenMesh, device: PeerId): void => {
  const signed = mesh.grants.renew(device, LIFETIME);
  // one taken out of the group is not signed for again, and that is no failure
  if (signed.isErr() && signed.error._tag !== "DeviceRevoked")
    mesh.engine.log.warn("access.failed", "a member's access could not be signed again", {
      cause: signed.error,
    });
};

/** Signs again whatever is due: an owner everybody's, and a device of a shared key its own. */
const renewDue = (mesh: OpenMesh, only: PeerId | undefined): void => {
  for (const { device } of mesh.grants.expiring(DUE_WITHIN))
    if (only === undefined || device === only) renewMember(mesh, device);
};

/** Where a device itself belongs, and as what. */
export const ownPlace = ({ schema, shared, record }: GroupPlace, self: PeerId) => {
  if (record === undefined && shared !== undefined)
    return { ...shared.membership, account: String(self) };
  const { partition = "", id = "", account = String(self) } = record ?? {};
  return { partition, id, role: topRole(schema, partition), account };
};

/** Whether a device may do anything in its group right now. */
export const isIn = (mesh: OpenMesh | undefined, device: PeerId): boolean => {
  const grant = mesh?.grants.get(device);
  return (
    mesh !== undefined &&
    grant?.partitions.some((each) => !isWithdrawn(mesh.engine, grant, each, device)) === true
  );
};

/** `{ organizationId: "…" }`: the one place somebody in a group works. */
export const workingIn = (partition: PartitionKey) => {
  const at = partition.indexOf(":");
  return { [`${partition.slice(0, at)}Id`]: partition.slice(at + 1) };
};

/** Signs a device's own access, where it signs and holds none, or holds less than an owner has. */
const signOwn = (on: OpenMesh, here: GroupPlace, owns: boolean): void => {
  const { schema, vouched } = here;
  const { peerId: device } = on.engine;
  const { partition, id, role, account } = ownPlace(here, device);
  const held = on.grants.latest(device);
  if (held !== undefined && (!owns || held.roles[`${partition}:${id}`] === role)) return;
  // SAFETY: vouched fields signed once are the ones signed again
  const user = vouched ?? (held?.claims as VouchedFields | undefined);
  signMember({ schema }, on, { partition, id }, { account, device, role, user }).unwrap();
};

/**
 * Settles the access a device holds as its copy opens, and keeps signing where it signs: an owner
 * for everybody, and a device that shares a key for itself. Returns the way to stop.
 */
export const keepSigning = (on: OpenMesh, here: GroupPlace): (() => void) => {
  const { shared, record, standing } = here;
  const self = on.engine.peerId;
  // access a replaced key signed is not taken any more: an owner is asked for it again
  if (record?.access !== undefined) on.grants.register(record.access);
  const owns = standing?.mine !== undefined;
  const signs = owns || (record === undefined && shared !== undefined);
  if (!signs) return () => undefined;
  signOwn(on, here, owns);
  if (record?.adopts === true)
    for (const { device } of on.grants.all()) if (device !== self) renewMember(on, device);
  const only = owns ? undefined : self;
  renewDue(on, only);
  const timer = setInterval(
    () => renewDue(on, only),
    Math.min(MAX_TIMER_MS, durationMs(LOOK_EVERY)),
  );
  return () => clearInterval(timer);
};
