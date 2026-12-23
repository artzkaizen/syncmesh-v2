import type { RoleSet } from "@syncmesh/policy";

import { nestedPartition, partitionId } from "@syncmesh/kernel";
import { NO_ROLES } from "@syncmesh/policy";
import { panic } from "@syncmesh/result";

import type { DrizzleColumnLike, DrizzleTableLike } from "./drizzle-source.js";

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
export interface Partition<
  N extends string = string,
  R extends string = string,
  O extends string = string,
> {
  /** The discriminant that marks a declared kind, for a manifest built where the types did not reach. */
  readonly declared: true;
  readonly name: N;
  /**
   * End-to-end encrypted content (book ch. 14): every carrier holds ciphertext, including the
   * server's custody role. Buys operator-proof custody, costs **all** server-side judgment for
   * this kind — no Postgres fold, no watchdogs, no corrections, because a judge has to read.
   */
  readonly sealed: boolean;
  /**
   * The roles its rules may name, as {@link ranked} or {@link unranked} built them; the roles of
   * the partition around it where it declares none of its own, and {@link NO_ROLES} for a kind
   * whose rules never name one.
   */
  readonly roles: RoleSet<R>;
  /** The names of the partitions around this one, outermost first; empty for one within none. */
  readonly outer: readonly O[];
  /** The partition this one is within, for good. */
  readonly within?: Partition | undefined;
  /** Which role in the partition around it is which role here, without anybody being added. */
  readonly inherit?: Readonly<Record<string, string>> | undefined;
}

/** The field a partition's id goes by, and one for each partition around it: `workspaceId`, `organizationId`. */
export type PartitionIdFields<N extends string, O extends string> = {
  readonly [K in `${N | O}Id`]: string;
};

/** Which partition, by its id: the ids of the ones around it beside it where it is within any. */
export type PartitionIds<N extends string, O extends string> = [O] extends [never]
  ? string
  : PartitionIdFields<N, O>;

/**
 * A declared partition, for one table whose column for it is not named `<partition>Id`: what
 * `organization.column(notes.org)` returns.
 */
export interface PlacedPartition<
  N extends string = string,
  R extends string = string,
  O extends string = string,
> extends Partition<N, R, O> {
  /** The partition this is, and the table's own column that holds its id. */
  readonly placed: {
    readonly partition: Partition<N, R, O>;
    readonly column: DrizzleColumnLike;
  };
}

/**
 * A declared partition, for a table with no column for it, whose rows are where the rows they
 * point at are: what `organization.through(invoices, lines.invoiceId)` returns.
 */
export interface ThroughPartition<
  N extends string = string,
  R extends string = string,
  O extends string = string,
> extends Partition<N, R, O> {
  /** The partition this is, the table that says which one, and the column that says which of its rows. */
  readonly pointed: {
    readonly partition: Partition<N, R, O>;
    readonly table: DrizzleTableLike;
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
  /** Which one: the organization's id, and for one within others `acme/design`, outermost first. */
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
export type MembershipArgs<
  R extends string,
  N extends string = string,
  O extends string = never,
> = [R] extends [never]
  ? [id: PartitionIds<N, O>, held?: HeldAbilities<never>]
  : [O] extends [never]
    ? [id: string, held: R | HeldAbilities<R>]
    : // a role around it may already say what is held here
      [id: PartitionIds<N, O>, held?: R | HeldAbilities<R>];

/** What {@link partition} returns: the partition, and a way to name the column a table keeps its id in. */
export interface DeclaredPartition<
  N extends string = string,
  R extends string = string,
  O extends string = never,
> extends Partition<N, R, O> {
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
  readonly membership: (...args: MembershipArgs<R, N, O>) => Membership<N, R>;
  /**
   * One partition of this kind, by its id: `organization.of("acme")`, and
   * `workspace.of({ organizationId: "acme", workspaceId: "design" })`.
   */
  readonly of: (id: PartitionIds<N, O>) => PartitionRef<N>;
  /**
   * The same partition, for a table whose column for it has another name than `<partition>Id`.
   *
   * @example
   * notes: { table: notes, partition: organization.column(notes.org), allow: … }
   */
  readonly column: (column: DrizzleColumnLike) => PlacedPartition<N, R, O>;
  /**
   * The same partition, for a table that names none itself: each row is where the row it points
   * at is. For tables only the server writes, both of them.
   *
   * @example
   * lines: {
   *   table: lines,
   *   partition: organization.through(invoices, lines.invoiceId),
   *   writes: "server",
   *   allow: ({ user }) => ({ read: user.role("member") }),
   * }
   */
  readonly through: (
    table: DrizzleTableLike,
    column: DrizzleColumnLike,
  ) => ThroughPartition<N, R, O>;
}

/** The role names a table in this kind may write in `role(...)`. */
export type RolesOf<P> = P extends Partition<string, infer R> ? R : never;

/** What {@link partition} may say of a kind that is within another. */
export interface WithinOptions<W extends Partition, R extends string> {
  /** The partition each one of these is in, for good: a workspace in an organization. */
  readonly within: W;
  /**
   * Who in the partition around them is in every one of these without being added, and as what:
   * `{ owner: "admin", admin: "admin" }`. One made with no connection is covered from the start.
   */
  readonly inherit?: { readonly [K in RolesOf<W>]?: R };
}

const nestedKinds = (within: Partition | undefined): readonly string[] =>
  within === undefined ? [] : [...within.outer, within.name];

/** One partition's id as its key holds it: its own, after the ids of the ones around it. */
const composedId = (
  name: string,
  outer: readonly string[],
  id: string | Readonly<Record<string, string>>,
): string => {
  if (!(id instanceof Object)) return id;
  const ids = [...outer, name].map((kind) => id[`${kind}Id`] ?? "");
  return nestedPartition(name, ids).map(partitionId).unwrap();
};

/**
 * Declares a partition kind.
 *
 * ```ts
 * const ward = partition("ward", { roles: ranked("consultant", "nurse", "student") });
 * const notes = partition("notes", { sealed: true, roles: ward.roles });
 * ```
 *
 * One may be within another. Each workspace syncs on its own, and a device holds the rows of the
 * ones its person is in; with no roles of its own it uses the roles of what it is within.
 *
 * ```ts
 * const workspace = partition("workspace", {
 *   within: organization,
 *   inherit: { owner: "owner", admin: "admin" },
 * });
 * ```
 */
export function partition<
  const N extends string,
  W extends Partition,
  const R extends string = RolesOf<W>,
>(
  name: N,
  options: {
    readonly sealed?: boolean;
    readonly roles?: RoleSet<R>;
  } & WithinOptions<W, NoInfer<R>>,
): DeclaredPartition<N, R, OuterOf<W> | W["name"]>;
export function partition<const N extends string, const R extends string = never>(
  name: N,
  options?: {
    readonly sealed?: boolean;
    readonly roles?: RoleSet<R>;
    readonly within?: undefined;
  },
): DeclaredPartition<N, R>;
export function partition(
  name: string,
  options: {
    readonly sealed?: boolean;
    readonly roles?: RoleSet;
    readonly within?: Partition | undefined;
    readonly inherit?: Readonly<Record<string, string | undefined>>;
  } = {},
): DeclaredPartition<string, string, string> {
  if (RESERVED.has(name)) panic(`partition kind "${name}" is reserved`);
  if (parseTableName(name).isErr())
    panic(`partition kind "${name}": a kind name follows the table grammar`);
  const { within } = options;
  if (within !== undefined && (isReserved(within) || isPlaced(within) || isThrough(within)))
    panic(`partition kind "${name}": it is within a partition the app declared, by its own value`);
  const roles = options.roles ?? within?.roles ?? NO_ROLES;
  const outer = nestedKinds(within);
  if (outer.includes(name)) panic(`partition kind "${name}" is within itself`);
  const kind = {
    declared: true,
    name,
    sealed: options.sealed ?? false,
    roles,
    outer,
    ...(within !== undefined && { within, inherit: inherited(name, roles, options.inherit) }),
  } as const;
  const id = (given: string | Readonly<Record<string, string>>) => composedId(name, outer, given);
  const declared: DeclaredPartition<string, string, string> = {
    ...kind,
    membership: (given: Parameters<typeof id>[0], held?: string | HeldAbilities<string>) =>
      held instanceof Object
        ? { partition: name, id: id(given), role: held.role, abilities: held.abilities }
        : { partition: name, id: id(given), role: held },
    of: (given) => ({ partition: name, id: id(given) }),
    column: (column) => ({ ...kind, placed: { partition: declared, column } }),
    through: (table, column) => ({ ...kind, pointed: { partition: declared, table, column } }),
  };
  return declared;
}

/** The names of the partitions around one, in its type. */
export type OuterOf<P> = P extends Partition<string, string, infer O> ? O : never;

/** `inherit`, checked the way the types cannot: each role it gives is one of this partition's. */
const inherited = (
  name: string,
  roles: RoleSet,
  inherit: Readonly<Record<string, string | undefined>> = {},
): Readonly<Record<string, string>> => {
  const given = Object.entries(inherit).flatMap(([from, to]) =>
    to === undefined ? [] : [[from, to] as const],
  );
  const odd = given.find(([, to]) => !roles.names.includes(to));
  if (odd !== undefined)
    panic(`partition kind "${name}": inherit gives "${odd[1]}", no role of it`);
  return Object.fromEntries(given);
};

/** Whether a table entry's partition names the column that holds its id. */
export const isPlaced = (value: Partition): value is PlacedPartition => "placed" in value;

/** Whether a table's partition is said by another table's rows. */
export const isThrough = (value: Partition): value is ThroughPartition => "pointed" in value;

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
export const everyone: Partition<"global", never, never> = {
  declared: true,
  name: "global",
  sealed: false,
  roles: NO_ROLES,
  outer: [],
};

/** The user's own devices hold the rows, and the user writes them. On the wire its name is `user`. */
export const personal: Partition<"user", never, never> = {
  declared: true,
  name: "user",
  sealed: false,
  roles: NO_ROLES,
  outer: [],
};

/** The rows never leave this device, and are refused on the wire. Its stored name is `local`. */
export const deviceOnly: Partition<"local", never, never> = {
  declared: true,
  name: "local",
  sealed: false,
  roles: NO_ROLES,
  outer: [],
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
