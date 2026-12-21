import type { Membership, RoleSet, StandardSchemaV1 } from "@syncmesh/schema";

import { personal } from "@syncmesh/schema";

import type { ActivePartitions } from "../acting.js";

import { partitionField } from "../acting.js";

/** What signing access reads off a schema: its partitions, their roles, what is known of a user. */
export interface AccessSchema {
  readonly kinds: readonly string[];
  readonly kindRoles: (kind: string) => RoleSet;
  readonly user?: StandardSchemaV1 | undefined;
  /** The schema's tables, each with the kind of partition it is in. */
  readonly entries?: readonly { readonly partition: string }[];
}

/**
 * The account the server's own node writes under, in every partition it serves. No user may
 * have this id: a person signed in under it would share the server's account.
 */
export const SERVER_ACCOUNT = "server";

/**
 * `user:ada`: the partition that is one person's own, where the schema has a table in `personal`.
 * Every device that person is signed in on is signed access to it; nobody else's ever is. Nobody,
 * and the server's own node, are no person and have none.
 */
export const personalKey = (
  schema: Pick<AccessSchema, "entries">,
  userId: string,
): string | undefined =>
  userId !== "" &&
  userId !== SERVER_ACCOUNT &&
  schema.entries?.some((entry) => entry.partition === personal.name) === true
    ? `${personal.name}:${userId}`
    : undefined;

/** `organization:acme`: the partition a membership is of, as the engine names it. */
export const membershipKey = (held: Pick<Membership, "partition" | "id">): string =>
  `${held.partition}:${held.id}`;

/** The partitions somebody says they are working in, as the engine names them. */
export const workingKeys = (working: ActivePartitions, kinds: readonly string[]): string[] =>
  kinds.flatMap((kind) => {
    const id = working[partitionField(kind)];
    return id === undefined ? [] : [`${kind}:${id}`];
  });

/** Whether a membership names a partition the schema declares, and a role that partition has. */
export const fitsSchema = (schema: AccessSchema, held: Membership): boolean => {
  if (!schema.kinds.includes(held.partition)) return false;
  const { names } = schema.kindRoles(held.partition);
  return names.length === 0 ? held.role === undefined : names.some((name) => name === held.role);
};

/** The most senior role a partition declares: the first one named. None where it declares none. */
export const topRole = (schema: AccessSchema, kind: string): string | undefined =>
  schema.kindRoles(kind).names[0];

/**
 * What one device's access says: one role, and the partitions that role is held in.
 *
 * Access carries one role for all the partitions it names. Somebody whose memberships hold
 * different roles gets the role of the partition they are working in, in every partition
 * where they hold that role; `left` is the rest, which that device does not sync until it
 * works in one of them.
 */
export interface AccessChoice {
  readonly role: string | undefined;
  /** The partition the role was taken from first: what a later re-issue keeps to. */
  readonly partitions: readonly string[];
  readonly left: readonly Membership[];
}

/**
 * Settles what a device's access names.
 *
 * @param prefer Partition keys, most wanted first: where the device works, then what it held.
 */
export function chooseAccess(
  memberships: readonly Membership[],
  prefer: readonly string[],
): AccessChoice {
  const wanted = prefer
    .map((key) => memberships.find((held) => membershipKey(held) === key))
    .find((held) => held !== undefined);
  const first = wanted ?? memberships[0];
  if (first === undefined) return { role: undefined, partitions: [], left: [] };
  const same = memberships.filter((held) => held.role === first.role);
  const keys = [first, ...same.filter((held) => held !== first)].map(membershipKey);
  return {
    role: first.role,
    partitions: [...new Set(keys)],
    left: memberships.filter((held) => held.role !== first.role),
  };
}
