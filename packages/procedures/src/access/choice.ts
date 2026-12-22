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

/** What one device's access says: the partitions its user is in, and the role held in each. */
export interface AccessChoice {
  readonly partitions: readonly string[];
  /** By partition key; a partition that declares no roles is not named. */
  readonly roles: Readonly<Record<string, string>>;
}

/** Whether `next` is held above `held` where the partition ranks its roles. */
const outranks = (schema: AccessSchema, next: Membership, held: Membership): boolean => {
  const { names, ordered } = schema.kindRoles(next.partition);
  return ordered && names.indexOf(next.role ?? "") < names.indexOf(held.role ?? "");
};

/**
 * What a device's access names: every membership, each with its own role. Of two memberships of
 * one partition the more senior role stands, and where roles have no order the first.
 */
export function chooseAccess(
  schema: AccessSchema,
  memberships: readonly Membership[],
): AccessChoice {
  const held = new Map<string, Membership>();
  for (const each of memberships) {
    const key = membershipKey(each);
    const known = held.get(key);
    if (known === undefined || outranks(schema, each, known)) held.set(key, each);
  }
  const roles = [...held].flatMap(([key, { role }]) => (role === undefined ? [] : [[key, role]]));
  return { partitions: [...held.keys()], roles: Object.fromEntries(roles) };
}
