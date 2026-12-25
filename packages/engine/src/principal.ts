import type { PartitionKey } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { ABILITIES, isWithin, withAbilities } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";

/** Somebody in the partitions within one: each they are named in, and each kind they hold whole. */
export interface NestedPrincipals {
  readonly exact: readonly (readonly [partition: PartitionKey, principal: Principal])[];
  readonly covers: readonly (readonly [of: string, principal: Principal])[];
}

/** What somebody holds in every partition of one kind within another. */
export interface HeldWithin {
  readonly partition: PartitionKey;
  readonly of: string;
  readonly role?: string | undefined;
  readonly abilities?: readonly string[] | undefined;
  readonly outer?: Readonly<Record<string, string>> | undefined;
}

/** What somebody holds in one partition by holding every one of its kind around it. */
const coveredBy = (principal: Principal, partition: string): HeldWithin | undefined =>
  principal.within?.find((each) =>
    // SAFETY: a principal's partitions are keys its access names, or a call's that the scope built
    isWithin(partition as PartitionKey, each.partition, each.of),
  );

/** Who a rule is evaluated for: what a grant says about its holder, or an actor a server vouches for. */
export type Principal = Pick<Grant, "account" | "role" | "claims"> & {
  /**
   * The role held in each partition, by its key: `{ "organization:acme": "admin" }`. Where it is
   * given it is the whole answer, and a partition it does not name is one with no role.
   */
  readonly roles?: Readonly<Record<string, string>>;
  /** The abilities held in each partition, by its key: `{ "organization:acme": ["notes.delete"] }`. */
  readonly abilities?: Readonly<Record<string, readonly string[]>>;
  /** The role held in what each partition is within, by its key and then by kind. */
  readonly outer?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** What they hold in every partition of a kind within another. */
  readonly within?: readonly HeldWithin[];
  /** Who they are in each partition within the one they were narrowed to; absent where they are in none. */
  readonly nested?: NestedPrincipals;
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
 * abilities in it, they hold every one of its kind around it, or it is their own. Everybody belongs to what is in no partition, and nobody named to nothing
 * else.
 */
export function belongsTo(principal: Principal, partition: string | undefined): boolean {
  const { account, role, roles, partitions, abilities, claims } = principal;
  if (partition === undefined) return true;
  if (account === "") return false;
  if (partitions?.includes(partition) === true || roles?.[partition] !== undefined) return true;
  // abilities named for a partition are held in it: by its key, or once narrowed to it
  if (abilities?.[partition] !== undefined || Object.hasOwn(claims, ABILITIES)) return true;
  if (coveredBy(principal, partition) !== undefined) return true;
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
  const covered = partition === undefined ? undefined : coveredBy(principal, partition);
  const role =
    roles === undefined
      ? held
      : own
        ? (roles[partition ?? ""] ?? held)
        : (roles[partition] ?? covered?.role);
  const partitions =
    principal.partitions === undefined || partition === undefined
      ? undefined
      : belongsTo(principal, partition)
        ? [partition]
        : [];
  return omitUndefined({
    account,
    role,
    claims: partition === undefined ? claims : vouchedWithin(principal, partition, covered),
    partitions,
    // one narrowed to this partition already says who they are inside it
    nested:
      partition === undefined ? undefined : (nestedIn(principal, partition) ?? principal.nested),
  });
}

/** Everywhere somebody is, by name, inside one partition, and what they hold whole there. */
const nestedIn = (principal: Principal, outer: string): NestedPrincipals | undefined => {
  const { roles = {}, abilities = {}, partitions = [], within = [] } = principal;
  const inside = `${outer.slice(outer.indexOf(":") + 1)}/`;
  const keys = new Set([...Object.keys(roles), ...Object.keys(abilities), ...partitions]);
  const exact = [...keys]
    .filter((key) => key.slice(key.indexOf(":") + 1).startsWith(inside))
    .map((key) => {
      // SAFETY: a principal's roles and partitions are filed under partition keys
      const partition = key as PartitionKey;
      return [partition, principalWithin(principal, key)] as const;
    });
  const covers = within
    .filter((each) => String(each.partition) === outer)
    .map(({ of, role, ...held }) => {
      const claims = withAbilities(principal.claims, held);
      return [of, omitUndefined({ account: principal.account, role, claims })] as const;
    });
  return exact.length + covers.length === 0 ? undefined : { exact, covers };
};

/** The vouched fields as they stand in one partition, with the abilities and outer roles held there. */
const vouchedWithin = (
  principal: Principal,
  partition: string,
  covered: HeldWithin | undefined,
): Principal["claims"] => {
  const abilities = principal.abilities?.[partition] ?? covered?.abilities;
  const outer = principal.outer?.[partition] ?? covered?.outer;
  // named already for the one partition: narrowing again says the same
  const narrowed =
    principal.abilities === undefined && principal.outer === undefined && covered === undefined;
  return narrowed ? principal.claims : withAbilities(principal.claims, { abilities, outer });
};

/**
 * A principal as `checkAuthor` resolved it, with what it is confined to when whatever vouched for
 * it named any partitions. A {@link Grant} already satisfies this; a link does not name
 * partitions, and `undefined` is "this rung has nothing to say" rather than "no partitions".
 */
export type Author = Principal & { readonly entries?: ReadonlyMap<PartitionKey, unknown> };
