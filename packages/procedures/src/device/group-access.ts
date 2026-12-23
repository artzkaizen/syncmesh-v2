import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { isWithdrawn, revokeDevices } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, createIdentity, randomBytes } from "@syncmesh/wire";

import type { GroupSeat, OpenMesh } from "./group-seat.js";
import type {
  Group,
  GroupAccess,
  GroupMember,
  GroupRefused,
  InviteOptions,
} from "./group-types.js";

import { topRole } from "../access/choice.js";
import { asError } from "../errors.js";
import { createEntrance } from "./group-entrance.js";
import { IN_NONE, signMember } from "./group-seat.js";
import { refused } from "./group-types.js";
import { writeInvite } from "./invite.js";

/** How long an invite may be taken up unless it says. */
const INVITED_FOR = { hours: 24 };

/** Whether the group took a device out: its record stays, and says what it wrote before. */
const isRemoved = (mesh: OpenMesh, device: PeerId, about: string): boolean => {
  const key = parsePartitionKey(about).unwrapOr(undefined);
  return key !== undefined && isWithdrawn(mesh.engine, mesh.grants.latest(device), key, device);
};

/** Everybody in a group by the access this device holds of theirs, less whoever was taken out. */
const listMembers = (mesh: OpenMesh, about: string): readonly GroupMember[] => {
  const byUser = new Map<string, GroupMember>();
  const present = mesh.grants.all().filter(({ device }) => !isRemoved(mesh, device, about));
  for (const { account, device, roles } of present) {
    const known = byUser.get(account);
    byUser.set(account, {
      user: account,
      role: roles[about] ?? known?.role,
      devices: [...(known?.devices ?? []), device],
      you: known?.you === true || device === mesh.engine.peerId,
    });
  }
  return [...byUser.values()];
};

/** Letting devices in, and changing who is in: what a group's owner does, on the phone with its key. */
const createOwnership = (seat: GroupSeat) => {
  /** The group and its mesh, or why this device may not do what only its owner does. */
  const owned = (group?: Group) => {
    const [record, mesh] = [seat.record(), seat.mesh()];
    if (record === undefined || mesh === undefined) return refused(IN_NONE);
    if (group !== undefined && group.id !== record.id)
      return refused(`this device is in ${record.name}, and not in ${group.name}`);
    return record.standing === "owner"
      ? Result.ok({ record, mesh, about: `${record.partition}:${record.id}` })
      : refused(`only the owner of ${record.name} does that, from the phone that has its key`);
  };
  type Owned = Extract<ReturnType<typeof owned>, { readonly status: "ok" }>["value"];

  const unknownRole = ({ record }: Owned, role: string | undefined): string | undefined => {
    const { names } = seat.schema.kindRoles(record.partition);
    return names.length === 0 || (role !== undefined && names.includes(role))
      ? undefined
      : `${String(role)} is no role of ${record.partition}`;
  };

  const letIn = (
    own: Owned,
    account: string,
    {
      role,
      user,
      expiresIn = INVITED_FOR,
    }: Omit<InviteOptions<string>, "role"> & {
      readonly role: string | undefined;
    },
  ): ResultType<Uint8Array, GroupRefused> => {
    const odd = unknownRole(own, role);
    if (odd !== undefined) return refused(odd);
    const device = randomBytes(32);
    const access = signMember(seat, own.mesh, own.record, {
      account,
      device: createIdentity(device).unwrap().peerId,
      role,
      ...(user !== undefined && { user }),
    });
    if (access.isErr()) return refused(access.error.message);
    const { partition, id, name, issuer, authority } = own.record;
    const until = seat.clock().add(Temporal.Duration.from(expiresIn));
    return Result.ok(
      writeInvite({
        partition,
        id,
        name,
        issuer,
        authority,
        account,
        device,
        access: access.value,
        until,
      }),
    );
  };

  /** The devices of somebody in an owned group. */
  const devices = ({ record, mesh }: Owned, user: string) => {
    const held = mesh.grants.all().filter((grant) => grant.account === user);
    return held.length === 0
      ? refused(`nobody called ${user} is in ${record.name}`)
      : Result.ok(held);
  };

  return {
    invite: async (group, options) =>
      owned(group).andThen((own) => letIn(own, `member-${bytesToHex(randomBytes(8))}`, options)),
    linkDevice: async () =>
      owned().andThen((own) => {
        const { account, partition } = own.record;
        const role = topRole(seat.schema, partition);
        const user = own.mesh.grants.latest(own.mesh.engine.peerId)?.claims;
        // SAFETY: what this device was signed for is what `create` was given
        return letIn(own, account, { role, ...(user !== undefined && { user: user as never }) });
      }),
    members: (group) => {
      const [record, mesh] = [seat.record(), seat.mesh()];
      const here = record ?? seat.shared?.membership;
      return mesh === undefined || here === undefined || here.id !== group.id
        ? []
        : listMembers(mesh, `${here.partition}:${here.id}`);
    },
    setRole: async (group, user, role) => {
      const own = owned(group);
      if (own.isErr()) return own;
      const odd = unknownRole(own.value, role);
      if (odd !== undefined) return refused(odd);
      const held = devices(own.value, user);
      if (held.isErr()) return held;
      for (const { device, claims } of held.value) {
        // SAFETY: vouched fields signed once are the ones signed again
        const again = { account: user, device, role, user: claims as never };
        const signed = signMember(seat, own.value.mesh, own.value.record, again);
        if (signed.isErr()) return refused(signed.error.message);
      }
      return Result.ok(undefined);
    },
    remove: async (group, user) => {
      const own = owned(group);
      if (own.isErr()) return own;
      if (user === own.value.record.account)
        return refused("an owner does not take themselves out");
      const held = devices(own.value, user);
      if (held.isErr()) return held;
      const { engine, grants } = own.value.mesh;
      const outcomes = await revokeDevices(
        engine,
        held.value.flatMap(({ device, partitions }) =>
          partitions.map((partition) => ({
            device,
            partition,
            reason: "removed",
            at: seat.clock(),
          })),
        ),
        grants,
      );
      const failed = outcomes.find((outcome) => outcome.status === "failed");
      return failed === undefined
        ? Result.ok(undefined)
        : refused(`taking ${user} out could not be written: ${asError(failed.error).message}`);
    },
  } satisfies Pick<GroupAccess, "invite" | "linkDevice" | "members" | "setRole" | "remove">;
};

/** `client.access` over a device's place in a group. */
export const createGroupAccess = (seat: GroupSeat): GroupAccess => ({
  get group() {
    const here = seat.record() ?? seat.shared?.membership;
    if (here === undefined) return undefined;
    const { partition, id } = here;
    return { partition, id, name: "name" in here ? here.name : id };
  },
  ...createEntrance(seat),
  ...createOwnership(seat),
});
