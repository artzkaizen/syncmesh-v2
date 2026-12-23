import type { Logger } from "@syncmesh/engine";
import type { AuthAdapter, ServerAccess } from "@syncmesh/procedures";
import type { Membership, Partition } from "@syncmesh/schema";

import { Result, panic } from "@syncmesh/result";

import type { EndpointHook } from "./ended-sessions.js";

import { endedSessionHooks } from "./ended-sessions.js";
import { createMemberships } from "./memberships.js";

/**
 * better-auth as a syncmesh server's one `auth` option, and its client plugin. Nothing here
 * imports better-auth at run time, so one entry serves the server and the browser.
 *
 * @module
 */

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the boundary with another library: a session, a member row and an endpoint's answer are better-auth's own shapes, which depend on its plugins, and each field read here is narrowed first */

/** better-auth's database, as the lookups this adapter makes of it. */
export interface Adapter {
  findMany<T>(asked: { model: string; where?: { field: string; value: string }[] }): Promise<T[]>;
}

interface Plugin {
  readonly id: string;
  readonly hooks?: { readonly before?: EndpointHook[]; readonly after?: EndpointHook[] };
}

/** The auth instance `betterAuth()` returned, as this adapter reads it. */
export interface BetterAuth {
  readonly api: {
    readonly getSession: (asked: { readonly headers: Headers }) => Promise<unknown>;
  };
  readonly $context: Promise<{
    readonly adapter: Adapter;
    // better-auth's own plugins are its own shapes; this adapter only adds one to the list
    readonly options: { plugins?: unknown[] | undefined };
  }>;
}

export interface BetterAuthAdapterOptions<N extends string> {
  /**
   * The partition a better-auth organization is. A member's role in the organization is the
   * role the schema's rules are judged by.
   */
  readonly organization: Partition<N, string>;
  /**
   * The partition a better-auth team is, declared `within` the organization's. better-auth's
   * teams have no role of their own, so neither does it: a member of a team holds the role they
   * have in the organization, and the session's active team is where a new tab starts.
   *
   * @example
   * betterAuthAdapter(auth, { organization, team: workspace })
   */
  readonly team?: Partition;
  /**
   * What somebody belongs to beside what better-auth says: a level it has no word for, or
   * memberships the app keeps in tables of its own. Where the app changes one of these it calls
   * `server.access.refresh(userId)` itself.
   *
   * @example
   * memberships: async (user) =>
   *   (await guestsOf(user.id)).map((guest) => organization.membership(guest.organizationId, "guest")),
   */
  readonly memberships?: (user: {
    readonly id: string;
  }) => Promise<readonly Membership[]> | readonly Membership[];
}

/** Whoever better-auth says is signed in, as the adapter hands them on. */
export interface BetterAuthUser {
  readonly name: string;
  readonly email: string;
}

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Every user id an endpoint's answer names, however it is nested: a member, or a list of them. */
const namedUsers = (value: unknown, depth = 0): string[] => {
  if (depth > 3 || typeof value !== "object" || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((each) => namedUsers(each, depth + 1));
  const fields = record(value);
  const own = text(fields["userId"]);
  return [
    ...(own === undefined ? [] : [own]),
    ...Object.values(fields).flatMap((each) => namedUsers(each, depth + 1)),
  ];
};

const ORGANIZATIONS = "/organization/";
const DELETED = "/organization/delete";
/** Where a role kept as data is made, changed or taken away: whoever holds it holds something else now. */
const ROLES = new Set(["create", "update", "delete"].map((verb) => `/organization/${verb}-role`));
/** The plugin this adapter adds to a running better-auth, by the id it is found again under. */
const HOOKS = "syncmesh-access";

/**
 * better-auth, with its organization plugin, as a syncmesh server's `auth`.
 *
 * A session is who a request is from; a membership of an organization is a membership of the
 * partition; the session's active organization is where a new tab starts. A role the partition
 * does not declare is one better-auth keeps as data (its dynamic access control), and is held as
 * the abilities its permissions name. When a member is added, removed or given another role, a
 * role is changed, or an organization is deleted, the adapter hears it and
 * calls `server.access.refresh` for whoever it changed. When somebody signs out, has sessions
 * revoked or is banned, their devices are asked again at once, and somebody whose account is
 * deleted has their access ended on every device.
 *
 * `auth.ts` stays plain better-auth: the adapter adds its hooks to the running instance.
 *
 * @example
 * const server = await createServer({
 *   schema, procedures, storage,
 *   auth: betterAuthAdapter(auth, { organization }),
 * });
 */
export function betterAuthAdapter<N extends string>(
  auth: BetterAuth,
  options: BetterAuthAdapterOptions<N>,
): AuthAdapter<BetterAuthUser> {
  const partition = options.organization.name;
  const idField = `${partition}Id`;
  const { team } = options;
  if (team !== undefined && team.within?.name !== partition)
    panic(
      `betterAuthAdapter: a team is in an organization, so the partition "${team.name}" is declared within "${partition}"`,
    );

  const signedIn = async (headers: Headers) => {
    const read = record(await auth.api.getSession({ headers }));
    const user = record(read["user"]);
    const id = text(user["id"]);
    if (id === undefined) return undefined;
    return {
      user: { id, name: text(user["name"]) ?? "", email: text(user["email"]) ?? "" },
      active: text(record(read["session"])["activeOrganizationId"]),
      team: text(record(read["session"])["activeTeamId"]),
    };
  };

  const membersOf = async (organizationId: string): Promise<readonly string[]> => {
    const { adapter } = await auth.$context;
    const members = await adapter.findMany<{ readonly userId: string }>({
      model: "member",
      where: [{ field: "organizationId", value: organizationId }],
    });
    return members.map((member) => member.userId);
  };

  /** The members of one organization, read before it is deleted, to be told after. */
  const leaving = new Map<string, readonly string[]>();

  const listen = async (
    access: ServerAccess,
    facts: { readonly log: Logger; readonly recheck: (userId: string) => Promise<void> },
  ) => {
    const { adapter, options: running } = await auth.$context;
    const sessions = endedSessionHooks({
      sessionUser: async (headers) => (await signedIn(headers))?.user.id,
      findMany: (asked) => adapter.findMany(asked),
      access,
      recheck: facts.recheck,
      log: facts.log,
    });
    const refreshed = async (users: readonly string[]): Promise<void> => {
      for (const userId of new Set(users)) {
        const done = await Result.tryPromise({
          try: () => access.refresh(userId),
          catch: (cause) => cause,
        });
        if (done.isErr())
          facts.log.error("access.failed", "a membership changed and access was not re-issued", {
            cause: done.error,
          });
      }
    };
    const plugin: Plugin = {
      id: HOOKS,
      hooks: {
        before: [
          sessions.before,
          {
            matcher: (context) => context.path === DELETED,
            handler: async (context) => {
              const organizationId = text(record(context.body)["organizationId"]);
              if (organizationId === undefined) return {};
              leaving.set(organizationId, await membersOf(organizationId));
              return {};
            },
          },
        ],
        after: [
          sessions.after,
          {
            matcher: (context) => context.path?.startsWith(ORGANIZATIONS) === true,
            handler: async (context) => {
              const { returned, session } = context.context;
              // an endpoint that refused changed nothing
              if (returned instanceof Error) return {};
              const working = text(record(record(session)["session"])["activeOrganizationId"]);
              const organizationId = text(record(context.body)["organizationId"]) ?? working ?? "";
              const gone = context.path === DELETED ? (leaving.get(organizationId) ?? []) : [];
              leaving.delete(organizationId);
              const caller = text(record(record(session)["user"])["id"]);
              const holders = ROLES.has(context.path ?? "") ? await membersOf(organizationId) : [];
              await refreshed([
                ...namedUsers(returned),
                ...holders,
                ...gone,
                ...(caller === undefined ? [] : [caller]),
              ]);
              return {};
            },
          },
        ],
      },
    };
    if (!Array.isArray(running.plugins))
      throw new Error(
        "betterAuthAdapter could not add its hooks: this better-auth has no plugin list, and it needs the organization plugin",
      );
    const { plugins } = running;
    plugins.push(plugin);
    return () => void plugins.splice(plugins.indexOf(plugin), 1);
  };

  return {
    user: async (request) => (await signedIn(request.headers))?.user,
    memberships: createMemberships(auth, options),
    active: async (_user, request) => {
      const session = await signedIn(request.headers);
      if (session?.active === undefined) return {};
      const working = { [idField]: session.active };
      return team === undefined || session.team === undefined
        ? working
        : { ...working, [`${team.name}Id`]: session.team };
    },
    "~auth": { listen },
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
