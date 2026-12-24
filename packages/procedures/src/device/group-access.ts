import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { isWithdrawn, revokeDevices } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal, addToInstant } from "@syncmesh/temporal";
import { bytesToHex, createIdentity, randomBytes } from "@syncmesh/wire";

import type { GroupSeat, OpenMesh, OwnedGroup } from "./group-seat.js";
import type {
  GroupAccess,
  GroupMember,
  GroupRefused,
  InviteOptions,
  VouchedFields,
} from "./group-types.js";

import { topRole } from "../access/choice.js";
import { writeGroupRows } from "../data/group-bytes.js";
import { asError } from "../errors.js";
import { createEntrance } from "./group-entrance.js";
import { createOwners } from "./group-owners.js";
import { oddRole, ownedBy, signMember } from "./group-seat.js";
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
const listMembers = (
  mesh: OpenMesh,
  about: string,
  owners: ReadonlySet<PeerId>,
): readonly GroupMember[] => {
  const byUser = new Map<string, GroupMember>();
  const present = mesh.grants.all().filter(({ device }) => !isRemoved(mesh, device, about));
  for (const { account, device, roles } of present) {
    const known = byUser.get(account);
    byUser.set(account, {
      user: account,
      role: roles[about] ?? known?.role,
      devices: [...(known?.devices ?? []), device],
      owner: known?.owner === true || owners.has(device),
      you: known?.you === true || device === mesh.engine.peerId,
    });
  }
  return [...byUser.values()];
};

/** Letting devices in, and changing who is in: what a group's owner does, on a phone with a key. */
const createOwnership = (seat: GroupSeat) => {
  const letIn = (
    own: OwnedGroup,
    account: string,
    {
      role,
      user,
      expiresIn = INVITED_FOR,
    }: Omit<InviteOptions<string>, "role"> & { readonly role: string | undefined },
  ): ResultType<Uint8Array, GroupRefused> => {
    const odd = oddRole(seat.schema, own.record.partition, role);
    if (odd !== undefined) return refused(odd);
    const device = randomBytes(32);
    const { peerId } = createIdentity(device).unwrap();
    const access = signMember(seat, own.mesh, own.record, { account, device: peerId, role, user });
    if (access.isErr()) return refused(access.error.message);
    const until = addToInstant(seat.clock(), Temporal.Duration.from(expiresIn));
    const { records } = own.record;
    return Result.ok(writeInvite({ records, account, device, access: access.value, until }));
  };

  /** The devices of somebody in an owned group. */
  const devices = ({ record, mesh }: OwnedGroup, user: string) => {
    const held = mesh.grants.all().filter((grant) => grant.account === user);
    return held.length === 0
      ? refused(`nobody called ${user} is in ${record.name}`)
      : Result.ok(held);
  };

  return {
    invite: async (group, options) =>
      ownedBy(seat, group).andThen((own) =>
        letIn(own, `member-${bytesToHex(randomBytes(8))}`, options),
      ),
    linkDevice: async () =>
      ownedBy(seat).andThen((own) => {
        const { account, partition } = own.record;
        const role = topRole(seat.schema, partition);
        // SAFETY: what this device was signed for is what `create` was given
        const user = own.mesh.grants.latest(own.mesh.engine.peerId)?.claims as
          | VouchedFields
          | undefined;
        return letIn(own, account, { role, ...(user !== undefined && { user }) });
      }),
    requests: (group) => (ownedBy(seat, group).isOk() ? [...seat.requests().values()] : []),
    approve: async ({ device }, { role, user }) => {
      const own = ownedBy(seat);
      if (own.isErr()) return own;
      const request = seat.requests().get(device);
      if (request === undefined) return refused("that device does not ask to be let in any more");
      const odd = oddRole(seat.schema, own.value.record.partition, role);
      if (odd !== undefined) return refused(odd);
      // one the group knew goes on as who it was; any other is its own person until told otherwise
      const account = request.user ?? device;
      return signMember(seat, own.value.mesh, own.value.record, { account, device, role, user })
        .map(() => undefined)
        .mapError(({ message }) => refused(message).error);
    },
    export: async (group) => {
      const own = ownedBy(seat, group);
      if (own.isErr()) return own;
      const { record, mesh, standing, about } = own.value;
      const signer = standing.trust.issuerKey;
      if (seat.read === undefined || signer === undefined)
        return refused("this device has no database, so it holds no rows to hand over");
      const read = await seat.read(mesh, about);
      if (read.isErr()) return refused(read.error.message);
      const { partition, id, name, records } = record;
      const people = [...new Set(mesh.grants.all().map(({ account }) => account))];
      const rows = { partition, id, name, at: seat.clock(), people, ...read.value };
      return Result.ok(writeGroupRows(rows, signer, records));
    },
    members: (group) => {
      const [record, mesh] = [seat.record(), seat.mesh()];
      const here = record ?? seat.shared?.membership;
      if (mesh === undefined || here === undefined || here.id !== group.id) return [];
      const owners = new Set(seat.standing()?.owners.map(({ device }) => device));
      return listMembers(mesh, `${here.partition}:${here.id}`, owners);
    },
    setRole: async (group, user, role) => {
      const own = ownedBy(seat, group);
      if (own.isErr()) return own;
      const odd = oddRole(seat.schema, own.value.record.partition, role);
      if (odd !== undefined) return refused(odd);
      const held = devices(own.value, user);
      if (held.isErr()) return held;
      for (const { device, claims } of held.value) {
        // SAFETY: vouched fields signed once are the ones signed again
        const again = { account: user, device, role, user: claims as VouchedFields };
        const signed = signMember(seat, own.value.mesh, own.value.record, again);
        if (signed.isErr()) return refused(signed.error.message);
      }
      return Result.ok(undefined);
    },
    remove: async (group, user) => {
      const own = ownedBy(seat, group);
      if (own.isErr()) return own;
      if (user === own.value.record.account)
        return refused("an owner does not take themselves out");
      const held = devices(own.value, user);
      if (held.isErr()) return held;
      const { owners } = own.value.standing;
      if (held.value.some(({ device }) => owners.some((owner) => owner.device === device)))
        return refused(
          `${user} is an owner too, and could let themselves in again: take their key first, with access.replaceKey`,
        );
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
  } satisfies Partial<GroupAccess>;
};

/** `client.access` over a device's place in a group. */
export const createGroupAccess = (seat: GroupSeat): GroupAccess => ({
  get group() {
    const here = seat.record() ?? seat.shared?.membership;
    if (here === undefined) return undefined;
    const { partition, id } = here;
    return { partition, id, name: "name" in here ? here.name : id };
  },
  subscribe: seat.subscribe,
  ...createEntrance(seat),
  ...createOwnership(seat),
  ...createOwners(seat),
});
