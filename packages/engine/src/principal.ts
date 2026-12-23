import type { PartitionKey } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { ABILITIES, withAbilities } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";

/** Who a rule is evaluated for: what a grant says about its holder, or an actor a server vouches for. */
export type Principal = Pick<Grant, "account" | "role" | "claims"> & {
  /**
   * The role held in each partition, by its key: `{ "organization:acme": "admin" }`. Where it is
   * given it is the whole answer, and a partition it does not name is one with no role.
   */
  readonly roles?: Readonly<Record<string, string>>;
  /** The abilities held in each partition, by its key: `{ "organization:acme": ["notes.delete"] }`. */
  readonly abilities?: Readonly<Record<string, readonly string[]>>;
  /**
   * The partitions they belong to, by key, as whoever vouches for them says: what a server's write
   * for somebody is held to. Absent, they belong where they hold a role, and nowhere else.
   */
  readonly partitions?: readonly string[];
};

/** A person's own partition, by its key: `user:ada`. */
const isOwn = (partition: string): boolean => partition.startsWith("user:");

/**
 * Whether somebody belongs to a partition: it is named as one of theirs, they hold a role or
 * abilities in it,
 * or it is their own. Everybody belongs to what is in no partition, and nobody named to nothing
 * else.
 */
export function belongsTo(principal: Principal, partition: string | undefined): boolean {
  const { account, role, roles, partitions, abilities, claims } = principal;
  if (partition === undefined) return true;
  if (account === "") return false;
  if (partitions?.includes(partition) === true || roles?.[partition] !== undefined) return true;
  // abilities named for a partition are held in it: by its key, or once narrowed to it
  if (abilities?.[partition] !== undefined || Object.hasOwn(claims, ABILITIES)) return true;
  if (isOwn(partition)) return partition === `user:${account}`;
  return partitions === undefined && roles === undefined && role !== undefined;
}

/**
 * A principal as they are in one partition: the role held there, with {@link Principal.roles}
 * read, and whether they belong there, with {@link Principal.partitions}.
 */
export function principalWithin(principal: Principal, partition: string | undefined): Principal {
  const { account, claims, roles, role: held } = principal;
  // what is in no partition, and a person's own, are theirs under whatever role they have
  const own = partition === undefined || isOwn(partition);
  const role =
    roles === undefined ? held : own ? (roles[partition ?? ""] ?? held) : roles[partition];
  const partitions =
    principal.partitions === undefined || partition === undefined
      ? undefined
      : belongsTo(principal, partition)
        ? [partition]
        : [];
  // named already for the one partition: narrowing again says the same
  const vouched =
    partition === undefined || principal.abilities === undefined
      ? claims
      : withAbilities(claims, principal.abilities[partition]);
  return omitUndefined({ account, role, claims: vouched, partitions });
}

/**
 * A principal as `checkAuthor` resolved it, with what it is confined to when whatever vouched for
 * it named any partitions. A {@link Grant} already satisfies this; a link does not name
 * partitions, and `undefined` is "this rung has nothing to say" rather than "no partitions".
 */
export type Author = Principal & { readonly entries?: ReadonlyMap<PartitionKey, unknown> };
