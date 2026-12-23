import type { RoleSet } from "@syncmesh/policy";

import { NO_ROLES } from "@syncmesh/policy";
import { panic } from "@syncmesh/result";

import type { DrizzleColumnLike } from "./drizzle-source.js";

import { parseTableName } from "./names.js";

/** The three kinds every manifest has without declaring them; a kind may not take one of these names. */
export const RESERVED = new Set<string>(["global", "user", "local"]);

/**
 * One partition kind, as the value that declares it (§2.1).
 *
 * A kind has a name, its roles, and whether it is sealed — and nothing else, because nothing
 * else about a kind is true. The tree form this replaces made a kind's *position* mean something:
 * D07 decided a nested kind would live in its parent's store, so where you wrote it decided which
 * file its rows went in. That was never implemented — `storeName` builds a filename from
 * `kind:id` with no parent lookup — so nesting silently degraded into "inherit the parent's role
 * ladder" and the place named after a kind was `{}`.
 *
 * Sharing a ladder is a value reference now, which is what the tree was faking:
 *
 * ```ts
 * const workspace = partition("workspace", { roles: ranked("owner", "admin", "member") });
 * const embargo   = partition("embargo",   { sealed: true, roles: workspace.roles });
 * ```
 *
 * The schema describes the data model. Where files go is storage's business, and a device that
 * holds too many of them is answered by `scopedStores`' cache, never by the app drawing a tree.
 */
export interface Partition<N extends string = string, R extends string = string> {
  /** The discriminant that marks a declared kind, for a manifest built where the types did not reach. */
  readonly declared: true;
  readonly name: N;
  /**
   * End-to-end encrypted content (book ch. 14): every carrier holds ciphertext, including the
   * server's custody role. Buys operator-proof custody, costs **all** server-side judgment for
   * this kind — no Postgres fold, no watchdogs, no corrections, because a judge has to read.
   */
  readonly sealed: boolean;
  /** The roles its rules may name, as {@link ranked} or {@link unranked} built them; {@link NO_ROLES} for a kind whose rules never name one. */
  readonly roles: RoleSet<R>;
}

/**
 * A declared partition, for one table whose column for it is not named `<partition>Id`: what
 * `organization.column(notes.org)` returns.
 */
export interface PlacedPartition<
  N extends string = string,
  R extends string = string,
> extends Partition<N, R> {
  /** The partition this is, and the table's own column that holds its id. */
  readonly placed: {
    readonly partition: Partition<N, R>;
    readonly column: DrizzleColumnLike;
  };
}

/**
 * One partition somebody belongs to, and the role they hold in it: what a server's `auth` option
 * answers `memberships` with.
 */
export interface Membership<N extends string = string, R extends string = string> {
  /** The partition's declared name: `"organization"`. */
  readonly partition: N;
  /** Which one: the organization's id. */
  readonly id: string;
  /** The role held there; `undefined` in a partition that declares no roles. */
  readonly role: R | undefined;
  /** What they may do there, by name, where the app keeps its roles as data. */
  readonly abilities?: readonly string[];
}

/** One partition by its id, as {@link DeclaredPartition.of} names it: what a server's own calls are about. */
export interface PartitionRef<N extends string = string> {
  readonly partition: N;
  readonly id: string;
}

/** What a role kept as data gives: its abilities, beside one of the partition's own roles or alone. */
export interface HeldAbilities<R extends string> {
  readonly role?: R;
  /** As `schema.parseAbilities` or `schema.abilities.only` returns them. */
  readonly abilities: readonly string[];
}

/** `membership`'s arguments: the id, and what is held there: a role, abilities, or both. */
export type MembershipArgs<R extends string> = [R] extends [never]
  ? [id: string, held?: HeldAbilities<never>]
  : [id: string, held: R | HeldAbilities<R>];

/** What {@link partition} returns: the partition, and a way to name the column a table keeps its id in. */
export interface DeclaredPartition<
  N extends string = string,
  R extends string = string,
> extends Partition<N, R> {
  /**
   * Somebody's membership of one partition of this kind. A role the partition did not declare is
   * a type error.
   *
   * @example
   * memberships: async (user) =>
   *   (await rows(user.id)).map((row) => organization.membership(row.organizationId, row.role)),
   *
   * @example Roles an admin edits, kept as rows
   * organization.membership(row.organizationId, { abilities: row.abilities })
   */
  readonly membership: (...args: MembershipArgs<R>) => Membership<N, R>;
  /** One partition of this kind, by its id: `organization.of("acme")`. */
  readonly of: (id: string) => PartitionRef<N>;
  /**
   * The same partition, for a table whose column for it has another name than `<partition>Id`.
   *
   * @example
   * notes: { table: notes, partition: organization.column(notes.org), allow: … }
   */
  readonly column: (column: DrizzleColumnLike) => PlacedPartition<N, R>;
}

/** The role names a table in this kind may write in `role(...)`. */
export type RolesOf<P> = P extends Partition<string, infer R> ? R : never;

/**
 * Declares a partition kind.
 *
 * ```ts
 * const ward = partition("ward", { roles: ranked("consultant", "nurse", "student") });
 * const notes = partition("notes", { sealed: true, roles: ward.roles });
 * ```
 */
export function partition<const N extends string, const R extends string = never>(
  name: N,
  options: {
    readonly sealed?: boolean;
    readonly roles?: RoleSet<R>;
  } = {},
): DeclaredPartition<N, R> {
  if (RESERVED.has(name)) panic(`partition kind "${name}" is reserved`);
  if (parseTableName(name).isErr())
    panic(`partition kind "${name}": a kind name follows the table grammar`);
  const kind = {
    declared: true,
    name,
    sealed: options.sealed ?? false,
    roles: options.roles ?? NO_ROLES,
  } as const;
  const membership = (id: string, held?: R | HeldAbilities<R>): Membership<N, R> =>
    held instanceof Object
      ? { partition: name, id, role: held.role, abilities: held.abilities }
      : { partition: name, id, role: held };
  const declared: DeclaredPartition<N, R> = {
    ...kind,
    // SAFETY: the conditional tuple is `[id]` or `[id, role]`, and this takes the wider of the two
    membership: membership as DeclaredPartition<N, R>["membership"],
    of: (id) => ({ partition: name, id }),
    column: (column) => ({ ...kind, placed: { partition: declared, column } }),
  };
  return declared;
}

/** Whether a table entry's partition names the column that holds its id. */
export const isPlaced = (value: Partition): value is PlacedPartition => "placed" in value;

/** One {@link RoleSet}; a name declared twice would make its position ambiguous, so it throws. */
const roleSet = <const N extends readonly string[]>(
  names: N,
  ordered: boolean,
): RoleSet<N[number]> => {
  if (new Set<string>(names).size !== names.length)
    panic(`roles: a role is named twice in ${names.join(", ")}`);
  return { names, ordered };
};

/**
 * The roles of a partition in seniority order, **most senior first**: on
 * `ranked("owner", "admin", "member")`, a rule that asks for a member admits an admin and an
 * owner too. A manifest that listed them the other way round would compile and invert every
 * permission in the app, which is why the order is named at the call site.
 */
export const ranked = <const N extends readonly string[]>(...names: N): RoleSet<N[number]> =>
  roleSet(names, true);

/**
 * The roles of a partition with no order between them: on `unranked("auditor", "billing")`, a
 * rule that asks for an auditor admits an auditor and nobody else.
 */
export const unranked = <const N extends readonly string[]>(...names: N): RoleSet<N[number]> =>
  roleSet(names, false);

/** @deprecated Use {@link ranked}. */
export const ladder = ranked;

/** @deprecated Use {@link unranked}. */
export const flat = unranked;

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- this IS the boundary: a manifest entry's `partition` is whatever the app wrote there, and telling a declared kind from anything else is the parse. There is no earlier place to do it. */

/** Whether a manifest entry's `partition` is a declared kind rather than something a generated manifest wrote there. */
export const isPartition = (value: unknown): value is Partition =>
  typeof value === "object" && value !== null && (value as Partition).declared === true;

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/**
 * Every device holds the rows and only the server writes them: reference data. A table in it
 * takes no `allow`, because what the partition is *is* its rule. On the wire its name is `global`.
 */
export const everyone: Partition<"global", never> = {
  declared: true,
  name: "global",
  sealed: false,
  roles: NO_ROLES,
};

/** The user's own devices hold the rows, and the user writes them. On the wire its name is `user`. */
export const personal: Partition<"user", never> = {
  declared: true,
  name: "user",
  sealed: false,
  roles: NO_ROLES,
};

/** The rows never leave this device, and are refused on the wire. Its stored name is `local`. */
export const deviceOnly: Partition<"local", never> = {
  declared: true,
  name: "local",
  sealed: false,
  roles: NO_ROLES,
};

/** @deprecated Use {@link everyone}. */
export const global = everyone;

/** @deprecated Use {@link personal}. */
export const user = personal;

/** @deprecated Use {@link deviceOnly}. */
export const local = deviceOnly;

/** One of the three partitions every app has, as the value that names it; a table in one takes no `allow`. */
export type ReservedPartition = typeof everyone | typeof personal | typeof deviceOnly;

/** Whether a partition is one of the three every app has. */
export const isReserved = (value: Partition): value is ReservedPartition =>
  value === everyone || value === personal || value === deviceOnly;
