import type { AllowBlock } from "@syncmesh/policy";
import type { AbilityFacts, Membership, RoleSet, StandardSchemaV1 } from "@syncmesh/schema";

import { ABILITIES } from "@syncmesh/kernel";
import { blockClaims } from "@syncmesh/policy";
import { personal, readAbilities } from "@syncmesh/schema";

import type { ActivePartitions } from "../acting.js";

import { partitionField } from "../acting.js";

/** What signing access reads off a schema: its partitions, their roles, what is known of a user. */
export interface AccessSchema {
  readonly kinds: readonly string[];
  readonly kindRoles: (kind: string) => RoleSet;
  readonly user?: StandardSchemaV1 | undefined;
  /** The schema's tables, each with the kind of partition it is in. */
  readonly entries?: readonly {
    readonly partition: string;
    readonly allow?: AllowBlock | undefined;
  }[];
  readonly dropped?: ReadonlySet<string> | undefined;
  /** What a role's abilities are read against; absent on a schema written with columns alone. */
  readonly abilityFacts?: AbilityFacts | undefined;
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
  if (held.role === undefined) return names.length === 0 || held.abilities !== undefined;
  return names.some((name) => name === held.role);
};

/** The most senior role a partition declares: the first one named. None where it declares none. */
export const topRole = (schema: AccessSchema, kind: string): string | undefined =>
  schema.kindRoles(kind).names[0];

/**
 * Every ability there is, where some rule asks for one: what whoever may do anything holds.
 * Nothing where no rule does, so access says no more than it has to.
 */
export const everyAbility = (schema: AccessSchema): readonly string[] | undefined => {
  const facts = schema.abilityFacts;
  if (facts === undefined) return undefined;
  const asked =
    facts.actions.length > 0 ||
    schema.entries?.some((entry) => entry.allow && blockClaims(entry.allow).has(ABILITIES));
  if (asked !== true) return undefined;
  const tables = [...facts.tables].flatMap(([table, own]) => own.map((name) => `${table}.${name}`));
  return [...tables, ...facts.actions.map((name) => `actions.${name}`)];
};

/**
 * A membership with its abilities as the schema names them today: one under a table's old name
 * is held under its new one, and one no table has is left out. `stale` is told of both.
 */
export const currentAbilities = (
  schema: AccessSchema,
  held: Membership,
  stale: (name: string, became: "renamed" | "unknown") => void,
): Membership => {
  const facts = schema.abilityFacts;
  if (held.abilities === undefined || facts === undefined) return held;
  const read = readAbilities(facts, held.abilities);
  for (const name of read.renamed) stale(name, "renamed");
  for (const name of read.unknown) stale(name, "unknown");
  return { ...held, abilities: read.known };
};

/** What one device's access says: the partitions its user is in, and the role held in each. */
export interface AccessChoice {
  readonly partitions: readonly string[];
  /** By partition key; a partition that declares no roles is not named. */
  readonly roles: Readonly<Record<string, string>>;
  /** By partition key; a partition whose membership names no abilities is not here. */
  readonly abilities: Readonly<Record<string, readonly string[]>>;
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
  const abilities: Record<string, readonly string[]> = {};
  // every ability of every membership: two roles in one partition are held side by side
  for (const each of memberships) {
    if (each.abilities === undefined) continue;
    const key = membershipKey(each);
    abilities[key] = [...new Set([...(abilities[key] ?? []), ...each.abilities])].sort();
  }
  const roles = [...held].flatMap(([key, { role }]) => (role === undefined ? [] : [[key, role]]));
  return { partitions: [...held.keys()], roles: Object.fromEntries(roles), abilities };
}
