import type { Membership, Partition } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";

import type { BetterAuth, BetterAuthAdapterOptions } from "./adapter.js";

import { record, text } from "./adapter.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the boundary with another library: a member row and a role row are better-auth's own shapes, and each field read here is narrowed first */

/** Every role a member holds: better-auth keeps several as one text, `"admin,billing"`. */
const heldRoles = (role: unknown): readonly string[] =>
  (text(role) ?? "").split(",").flatMap((each) => text(each.trim()) ?? []);

/** A role better-auth keeps as data, with its dynamic access control on. */
interface RoleRow {
  readonly organizationId: string;
  readonly role: string;
  readonly permission: unknown;
}

/** What such a role may do, as whole names: better-auth keeps `{ "notes": ["read"] }` as text. */
const roleAbilities = ({ permission }: RoleRow): readonly string[] => {
  const read =
    typeof permission === "string"
      ? Result.try(() => JSON.parse(permission) as unknown).unwrapOr({})
      : permission;
  return Object.entries(record(read)).flatMap(([table, own]) =>
    Array.isArray(own) ? own.map((name) => `${table}.${String(name)}`) : [],
  );
};

/** What somebody belongs to: better-auth's organizations and teams, and what the app adds. */
export function createMemberships<N extends string>(
  auth: BetterAuth,
  options: BetterAuthAdapterOptions<N>,
) {
  const partition = options.organization.name;
  const { team } = options;

  /** The teams somebody is in, each as a membership of the partition a team is. */
  const teamsOf = async (userId: string, kind: Partition): Promise<readonly Membership[]> => {
    const { adapter } = await auth.$context;
    const joined = await adapter.findMany<{ readonly teamId: string }>({
      model: "teamMember",
      where: [{ field: "userId", value: userId }],
    });
    const found = await Promise.all(
      joined.map(({ teamId }) =>
        adapter.findMany<{ readonly id: string; readonly organizationId: string }>({
          model: "team",
          where: [{ field: "id", value: teamId }],
        }),
      ),
    );
    return found.flat().map(({ id, organizationId }) => ({
      partition: kind.name,
      id: `${organizationId}/${id}`,
      role: undefined,
    }));
  };

  /**
   * One member as a membership of the partition. A role the partition declares is held by name,
   * the most senior where there are several; any other is one better-auth keeps as data, and is
   * held as the abilities its row gives.
   */
  const membership = async (id: string, role: unknown): Promise<Membership> => {
    const held = heldRoles(role);
    const { names } = options.organization.roles;
    const declared = names.find((name) => held.includes(name));
    const kept = held.filter((name) => !names.includes(name));
    if (kept.length === 0) return { partition, id, role: declared };
    const { adapter } = await auth.$context;
    // a better-auth without that feature has no such table, and then no role gives anything
    const rows = await Result.tryPromise({
      try: () =>
        adapter.findMany<RoleRow>({
          model: "organizationRole",
          where: [{ field: "organizationId", value: id }],
        }),
      catch: (cause) => cause,
    });
    const found = rows.unwrapOr([]).filter((row) => kept.includes(row.role));
    return found.length === 0
      ? { partition, id, role: declared ?? kept[0] }
      : { partition, id, role: declared, abilities: found.flatMap(roleAbilities) };
  };

  return async (user: { readonly id: string }): Promise<readonly Membership[]> => {
    const { adapter } = await auth.$context;
    const members = await adapter.findMany<{ organizationId: string; role: unknown }>({
      model: "member",
      where: [{ field: "userId", value: user.id }],
    });
    const own = await Promise.all(
      members.map((member) => membership(member.organizationId, member.role)),
    );
    const teams = team === undefined ? [] : await teamsOf(user.id, team);
    return [...own, ...teams, ...((await options.memberships?.(user)) ?? [])];
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
