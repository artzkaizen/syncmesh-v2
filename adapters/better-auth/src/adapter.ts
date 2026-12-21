import type { Logger } from "@syncmesh/engine";
import type { AuthAdapter, ServerAccess } from "@syncmesh/procedures";
import type { Partition } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";

import type { EndpointHook } from "./ended-sessions.js";

import { endedSessionHooks } from "./ended-sessions.js";

/**
 * better-auth as a syncmesh server's one `auth` option, and its client plugin. Nothing here
 * imports better-auth at run time, so one entry serves the server and the browser.
 *
 * @module
 */

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the boundary with another library: a session, a member row and an endpoint's answer are better-auth's own shapes, which depend on its plugins, and each field read here is narrowed first */

/** better-auth's database, as the lookups this adapter makes of it. */
interface Adapter {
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
}

/** Whoever better-auth says is signed in, as the adapter hands them on. */
export interface BetterAuthUser {
  readonly name: string;
  readonly email: string;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** A member's role as the schema reads it: the first, where better-auth holds several. */
const firstRole = (role: unknown): string | undefined => text(role)?.split(",")[0]?.trim();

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
/** The plugin this adapter adds to a running better-auth, by the id it is found again under. */
const HOOKS = "syncmesh-access";

/**
 * better-auth, with its organization plugin, as a syncmesh server's `auth`.
 *
 * A session is who a request is from; a membership of an organization is a membership of the
 * partition; the session's active organization is where a new tab starts. When a member is
 * added, removed or given another role, or an organization is deleted, the adapter hears it and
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

  const signedIn = async (headers: Headers) => {
    const read = record(await auth.api.getSession({ headers }));
    const user = record(read["user"]);
    const id = text(user["id"]);
    if (id === undefined) return undefined;
    return {
      user: { id, name: text(user["name"]) ?? "", email: text(user["email"]) ?? "" },
      active: text(record(read["session"])["activeOrganizationId"]),
    };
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
              const members = await adapter.findMany<{ readonly userId: string }>({
                model: "member",
                where: [{ field: "organizationId", value: organizationId }],
              });
              leaving.set(
                organizationId,
                members.map((member) => member.userId),
              );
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
              const organizationId = text(record(context.body)["organizationId"]) ?? "";
              const gone = context.path === DELETED ? (leaving.get(organizationId) ?? []) : [];
              leaving.delete(organizationId);
              const caller = text(record(record(session)["user"])["id"]);
              await refreshed([
                ...namedUsers(returned),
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
    memberships: async (user) => {
      const { adapter } = await auth.$context;
      const members = await adapter.findMany<{ organizationId: string; role: unknown }>({
        model: "member",
        where: [{ field: "userId", value: user.id }],
      });
      return members.map((member) => ({
        partition,
        id: member.organizationId,
        role: firstRole(member.role),
      }));
    },
    active: async (_user, request) => {
      const active = (await signedIn(request.headers))?.active;
      return active === undefined ? {} : { [idField]: active };
    },
    "~auth": { listen },
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
