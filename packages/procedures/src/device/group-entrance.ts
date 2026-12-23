import type { Result as ResultType } from "@syncmesh/result";
import type { Partition } from "@syncmesh/schema";

import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, createIdentity, parseGrant, randomBytes, sha256 } from "@syncmesh/wire";

import type { GroupRecord } from "./group-record.js";
import type { GroupSeat } from "./group-seat.js";
import type { Group, GroupAccess, InviteOptions } from "./group-types.js";

import { GroupRefused, refused } from "./group-types.js";
import { readInvite } from "./invite.js";

/** A group's id, from its signing key: the words alone say which group they are of. */
const groupId = (issuer: string): string =>
  bytesToHex(sha256(new TextEncoder().encode(issuer))).slice(0, 16);

/** The record of a group this device starts, under a key of its own. */
const started = (partition: Partition, seed: Uint8Array, name: string): GroupRecord => {
  const issuer = createIdentity(seed).unwrap().peerId;
  const device = randomBytes(32);
  const self = createIdentity(device).unwrap().peerId;
  return {
    standing: "owner",
    partition: partition.name,
    id: groupId(issuer),
    name,
    issuer,
    authority: self,
    account: self,
    device,
    signs: seed,
  };
};

/** Why a group cannot be started or joined here; `undefined` where it can. */
const standsInTheWay = ({ record, shared }: GroupSeat): string | undefined => {
  const now = record();
  if (now !== undefined) return `this device is in ${now.name} already`;
  return shared === undefined
    ? undefined
    : "this client's group shares one key: whoever has the secret is in, and nobody owns it";
};

/** Starting a group and joining one: what a device in none may do. */
export const createEntrance = (seat: GroupSeat) => {
  const begin = async (
    partition: Partition,
    seed: Uint8Array,
    { name, user }: { readonly name: string } & Pick<InviteOptions<string>, "user">,
  ): Promise<ResultType<Group, GroupRefused>> => {
    const why = standsInTheWay(seat);
    if (why !== undefined) return refused(why);
    if (!seat.schema.kinds.includes(partition.name) || partition.outer.length > 0)
      return refused(
        `a group is one ${partition.name}, and the schema has no such partition at its outermost`,
      );
    const entered = await seat.enter(started(partition, seed, name), user);
    return entered
      .map(({ id }) => ({ partition: partition.name, id, name }))
      .mapError(({ message }) => new GroupRefused({ message }));
  };
  return {
    create: async (partition, options) => {
      const seed = randomBytes(32);
      const begun = await begin(partition, seed, options);
      return begun.map((group) => ({ ...group, words: entropyToMnemonic(seed, wordlist) }));
    },
    restore: async (partition, words, options) => {
      const seed = Result.try(() => mnemonicToEntropy(words.trim().toLowerCase(), wordlist));
      return seed.isErr()
        ? refused("these are not the 24 words of a group")
        : begin(partition, seed.value, options);
    },
    accept: async (bytes) => {
      const why = standsInTheWay(seat);
      if (why !== undefined) return refused(why);
      const read = readInvite(bytes);
      if (read.isErr()) return refused("this is not an invite to a group");
      const { until, ...said } = read.value;
      if (Temporal.Instant.compare(seat.clock(), until) > 0)
        return refused(`this invite to ${said.name} could be taken up until ${until.toString()}`);
      if (parseGrant(said.access, said.issuer).isErr())
        return refused("this invite was not signed by the group it names");
      const entered = await seat.enter({ ...said, standing: "member" });
      return entered
        .map(({ partition, id, name }) => ({ partition, id, name }))
        .mapError(({ message }) => new GroupRefused({ message }));
    },
  } satisfies Pick<GroupAccess, "create" | "restore" | "accept">;
};
