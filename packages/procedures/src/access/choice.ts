import type { HeldWithin } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { AllowBlock } from "@syncmesh/policy";
import type { AbilityFacts, Membership, RoleSet, StandardSchemaV1 } from "@syncmesh/schema";

import { ABILITIES, isWithin } from "@syncmesh/kernel";
import { blockClaims } from "@syncmesh/policy";
import { personal, readAbilities } from "@syncmesh/schema";

import type { ActivePartitions } from "../acting.js";

import { partitionField } from "../acting.js";

/** What signing access reads off a schema: its partitions, their roles, what is known of a user. */
export interface AccessSchema {
  readonly kinds: readonly string[];
  readonly kindRoles: (kind: string) => RoleSet;
  readonly user?: StandardSchemaV1 | undefined;
  /** A kind and the kinds around it, outermost first; absent, no kind is within another. */
  readonly kindPath?: (kind: string) => readonly string[];
  /** Which role in the partition around a kind is which role in it. */
  readonly kindInherit?: (kind: string) => Readonly<Record<string, string>>;
  /** The schema's tables, each with the kind of partition it is in. */
  readonly entries?: readonly {
    readonly partition: string;
    readonly table?: { readonly name: string } | undefined;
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
export const workingKeys = (
  working: ActivePartitions,
  schema: Pick<AccessSchema, "kinds" | "kindPath">,
): string[] =>
  schema.kinds.flatMap((kind) => {
    const ids = kindPath(schema, kind).map((each) => working[partitionField(each)]);
    // SAFETY: with none missing, every one is an id
    return ids.includes(undefined) ? [] : [`${kind}:${(ids as string[]).join("/")}`];
  });

/** A kind and the kinds around it, outermost first. */
export const kindPath = (schema: Pick<AccessSchema, "kindPath">, kind: string): readonly string[] =>
  schema.kindPath?.(kind) ?? [kind];

/** The ids a membership's partition is named by: one, or one for each partition around it too. */
const partitionIdsOf = ({ id }: Pick<Membership, "id">): readonly string[] => id.split("/");

/** Whether a membership names a partition the schema declares, and a role that partition has. */
export const fitsSchema = (schema: AccessSchema, held: Membership): boolean => {
  if (!schema.kinds.includes(held.partition)) return false;
  const { names } = schema.kindRoles(held.partition);
  const path = kindPath(schema, held.partition);
  if (partitionIdsOf(held).length !== path.length) return false;
  // in a partition within another, a role held around it may be the one held in it
  if (held.role === undefined)
    return names.length === 0 || path.length > 1 || held.abilities !== undefined;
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
  /** The role held in what each partition is within, by its key and then by kind. */
  readonly outer: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** What is held in every partition of a kind within another: what a role there gives by itself. */
  readonly within: readonly Covering[];
}

/** One role held in every partition of a kind within another. */
export interface Covering extends HeldWithin {
  readonly role: string;
  readonly outer: Readonly<Record<string, string>>;
}

/** Whether what somebody was signed covers a partition: by name, or by holding every one of its kind. */
export const choiceCovers = (choice: AccessChoice, partition: string): boolean =>
  choice.partitions.includes(partition) ||
  // SAFETY: the room or the call a partition was read from is named by its key
  choice.within.some((each) => isWithin(partition as PartitionKey, each.partition, each.of));

/** Of two roles in one kind the more senior where they are ranked, and otherwise the first given. */
const senior = (
  schema: AccessSchema,
  kind: string,
  a: string | undefined,
  b: string | undefined,
): string | undefined => {
  if (a === undefined || b === undefined) return a ?? b;
  const { names, ordered } = schema.kindRoles(kind);
  return ordered && names.indexOf(b) < names.indexOf(a) ? b : a;
};

/** The partitions around one, outermost first, each with its kind and key. */
const around = (schema: AccessSchema, key: string) => {
  const at = key.indexOf(":");
  const ids = key.slice(at + 1).split("/");
  return kindPath(schema, key.slice(0, at))
    .slice(0, -1)
    .map((kind, depth) => ({ kind, key: `${kind}:${ids.slice(0, depth + 1).join("/")}` }));
};

/**
 * The role held in each partition somebody is named in: the one they were given, the one a role
 * around it gives, or, in a kind with no roles of its own, the one they hold around it.
 */
const settledRoles = (
  schema: AccessSchema,
  held: ReadonlyMap<string, Membership>,
): ReadonlyMap<string, string> => {
  const roles = new Map<string, string>();
  const outermostFirst = [...held].sort(([a], [b]) => a.split("/").length - b.split("/").length);
  for (const [key, { partition, role }] of outermostFirst) {
    const parent = around(schema, key).at(-1);
    const above = parent && roles.get(parent.key);
    const inherited = above === undefined ? undefined : schema.kindInherit?.(partition)[above];
    const shared = parent && schema.kindRoles(partition) === schema.kindRoles(parent.kind);
    const given = role ?? (shared === true ? above : undefined);
    const settled = senior(schema, partition, given, inherited);
    if (settled !== undefined) roles.set(key, settled);
  }
  return roles;
};

/** What a role in one partition gives in every partition of each kind within it, at any depth. */
const coverings = (
  schema: AccessSchema,
  partition: PartitionKey,
  kind: string,
  role: string,
  outer: Readonly<Record<string, string>>,
): readonly Covering[] =>
  schema.kinds
    .filter((each) => kindPath(schema, each).at(-2) === kind)
    .flatMap((of) => {
      const inside = schema.kindInherit?.(of)[role];
      if (inside === undefined) return [];
      const beyond = { ...outer, [kind]: role };
      return [
        { partition, of, role: inside, outer: beyond },
        ...coverings(schema, partition, of, inside, beyond),
      ];
    });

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
  const roles = settledRoles(schema, held);
  const outer: Record<string, Readonly<Record<string, string>>> = {};
  const within: Covering[] = [];
  for (const [key, { partition }] of held) {
    const beyond = Object.fromEntries(
      around(schema, key).flatMap((each) => {
        const role = roles.get(each.key);
        return role === undefined ? [] : [[each.kind, role] as const];
      }),
    );
    if (Object.keys(beyond).length > 0) outer[key] = beyond;
    const role = roles.get(key);
    if (role === undefined) continue;
    // SAFETY: a membership's key is `<kind>:<id>` of a kind the schema declares
    const named = key as PartitionKey;
    within.push(...coverings(schema, named, partition, role, beyond));
  }
  return {
    partitions: [...held.keys()],
    roles: Object.fromEntries(roles),
    abilities,
    outer,
    within,
  };
}
