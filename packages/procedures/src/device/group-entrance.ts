import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Partition } from "@syncmesh/schema";
import type { Identity, SharedBefore } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, randomBytes, signGroupOwner } from "@syncmesh/wire";

import type { GroupRecord } from "./group-record.js";
import type { GroupSeat } from "./group-seat.js";
import type { Group, GroupAccess, RestoreOptions, VouchedFields } from "./group-types.js";
import type { ReadInvite } from "./invite.js";

import { isIn } from "./group-signing.js";
import { GroupRefused, refused } from "./group-types.js";
import { freshWords, groupId, readWords } from "./group-words.js";
import { readInvite } from "./invite.js";

const named = ({ partition, id, name }: Group): Group => ({ partition, id, name });
const asRefused = ({ message }: Error): GroupRefused => new GroupRefused({ message });

/** The kinds of partition a group with no server can be: outermost, and with somebody in charge. */
const groupKinds = ({ schema }: GroupSeat): readonly string[] =>
  schema.kinds.filter(
    (kind) =>
      (schema.kindPath?.(kind) ?? [kind]).length === 1 && schema.kindRoles(kind).names.length > 0,
  );

/** Why this device cannot come into a group it is not in yet; `undefined` where it can. */
const standsInTheWay = ({ record, shared }: GroupSeat): string | undefined => {
  const now = record();
  if (now !== undefined) return `this device is in ${now.name} already`;
  return shared === undefined
    ? undefined
    : "this client's group shares one key: whoever has the secret is in, and nobody owns it. client.access.own makes this device its owner";
};

const oddKind = ({ schema }: GroupSeat, partition: Partition): string | undefined =>
  schema.kinds.includes(partition.name) && partition.outer.length === 0
    ? undefined
    : `a group is one ${partition.name}, and the schema has no such partition at its outermost`;

/** The group some words are of, as far as a phone that has met nobody in it can tell. */
const lostGroup = (seat: GroupSeat, recovery: Identity, { partition, name }: RestoreOptions) => {
  const { shared } = seat;
  // an app that ships a shared key has groups that began with it, and are met as they were then
  if (shared !== undefined) {
    const { partition: kind, id } = shared.membership;
    return Result.ok({ partition: kind, id, name: name ?? id, mesh: shared.signs.peerId });
  }
  const kinds = partition === undefined ? groupKinds(seat) : [partition.name];
  const [kind, ...more] = kinds;
  const odd = partition && oddKind(seat, partition);
  if (odd !== undefined) return refused(odd);
  return kind === undefined || more.length > 0
    ? refused(`say which partition the group is: ${kinds.join(", ")}`)
    : Result.ok({
        partition: kind,
        id: groupId(recovery),
        name: name ?? kind,
        mesh: recovery.peerId,
      });
};

/** The place of a device that owns a group under a key it makes here, as the group's words say it. */
const owning = async (
  seat: GroupSeat,
  recovery: Identity,
  group: Group & { readonly mesh: string; readonly before?: SharedBefore },
): Promise<GroupRecord> => {
  const signs = randomBytes(32);
  const { peerId } = await seat.self();
  const signing = createIdentity(signs).unwrap().peerId;
  const owner = { ...group, signing, device: peerId, at: seat.clock() };
  const { mesh, partition, id, name } = group;
  return {
    recovery: recovery.peerId,
    records: [signGroupOwner(recovery, owner)],
    mesh,
    partition,
    id,
    name,
    account: peerId,
    signs,
  };
};

/** Resolves once an owner has let a device back into the group it is in. */
const letInAgain = (
  seat: GroupSeat,
  self: PeerId,
  group: Group,
): Promise<ResultType<Group, GroupRefused>> =>
  new Promise((resolve) => {
    const off = seat.subscribe(() => {
      if (!isIn(seat.mesh(), self)) return;
      off();
      resolve(Result.ok(group));
    });
  });

/** Starting a group and joining one: what a device in none may do. */
export const createEntrance = (seat: GroupSeat) => {
  const enter = async (
    record: GroupRecord,
    vouched?: VouchedFields,
  ): Promise<ResultType<Group, GroupRefused>> =>
    (await seat.enter(record, vouched)).map(named).mapError(asRefused);

  /** A device that shares a key, or owned the group beside whoever wrote this invite, moves over as itself. */
  const move = (invite: ReadInvite): Promise<ResultType<Group, GroupRefused>> => {
    const self = seat.mesh()?.engine.peerId;
    if (self === undefined) return Promise.resolve(refused("this device's copy is still opening"));
    const { recovery, records, mesh, partition, id, name } = invite;
    const device = seat.record()?.device;
    return enter({
      recovery,
      records,
      mesh,
      partition,
      id,
      name,
      account: String(self),
      ...(device !== undefined && { device }),
    });
  };

  return {
    create: async (partition, { name, user }) => {
      const why = standsInTheWay(seat) ?? oddKind(seat, partition);
      if (why !== undefined) return refused(why);
      const { recovery, words } = freshWords();
      const group = { partition: partition.name, id: groupId(recovery), name };
      const started = await owning(seat, recovery, { ...group, mesh: recovery.peerId });
      return (await enter(started, user)).map((entered) => ({ ...entered, words }));
    },
    restore: async (words, options = {}) => {
      const now = seat.record();
      if (now !== undefined) return refused(`this device is in ${now.name} already`);
      const recovery = readWords(words);
      if (recovery.isErr()) return recovery;
      const group = lostGroup(seat, recovery.value, options);
      return group.isErr()
        ? group
        : enter(await owning(seat, recovery.value, group.value), options.user);
    },
    own: async (group) => {
      const { shared } = seat;
      const mesh = seat.mesh();
      const now = seat.record();
      if (now !== undefined) return refused(`${now.name} has an owner already`);
      if (shared === undefined || mesh === undefined)
        return refused("only a group whose devices share one key can be taken over like this");
      const { partition, id } = shared.membership;
      if (group.id !== id) return refused(`this device is in ${id}, and not in ${group.name}`);
      const { recovery, words } = freshWords();
      const place = await owning(seat, recovery, {
        partition,
        id,
        name: group.name,
        mesh: shared.signs.peerId,
        before: {
          key: shared.signs.peerId,
          devices: mesh.grants.all().map(({ device }) => device),
        },
      });
      const entered = await enter({ ...place, adopts: true });
      return entered.map((owned) => ({ ...owned, words }));
    },
    accept: async (bytes) => {
      const read = readInvite(bytes);
      if (read.isErr()) return refused("this is not an invite to a group");
      const invite = read.value;
      if (Temporal.Instant.compare(seat.clock(), invite.until) > 0)
        return refused(
          `this invite to ${invite.name} could be taken up until ${invite.until.toString()}`,
        );
      const now = seat.record();
      const began = now?.mesh ?? seat.shared?.signs.peerId;
      if (began === invite.mesh && now?.recovery !== invite.recovery) return move(invite);
      const why = standsInTheWay(seat);
      if (why !== undefined) return refused(why);
      const { recovery, records, mesh, partition, id, name, account, device, access } = invite;
      return enter({ recovery, records, mesh, partition, id, name, account, device, access });
    },
    ask: async (partition, { name }) => {
      const now = seat.record();
      const self = seat.mesh()?.engine.peerId;
      if (now !== undefined && self !== undefined && !isIn(seat.mesh(), self)) {
        seat.askAgain(name);
        return letInAgain(seat, self, named(now));
      }
      const why = standsInTheWay(seat) ?? oddKind(seat, partition);
      if (why !== undefined) return refused(why);
      const place = await seat.ask(partition.name, name);
      return place.isErr() ? refused(place.error.message) : enter(place.value);
    },
  } satisfies Pick<GroupAccess, "create" | "restore" | "own" | "accept" | "ask">;
};
