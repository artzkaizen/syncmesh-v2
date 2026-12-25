import type { MeshGrants } from "@syncmesh/client";
import type { JsonValue, PeerId } from "@syncmesh/kernel";
import type { Caller } from "@syncmesh/procedures";
import type { BetterAuthPlugin } from "better-auth";

import { parsePeerId } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import * as z from "zod";

/**
 * syncmesh for a server that signs people in with better-auth and its organization plugin.
 *
 * An organization is a workspace: one partition, one room. A member's role in the organization
 * is the role the schema's rules are judged by. Nothing here is a second permission model: it
 * says who the session is, and the schema decides.
 *
 * - {@link SyncmeshAuth.plugin} adds the two endpoints a device calls: what to trust, and
 *   enrolment.
 * - {@link SyncmeshAuth.caller} is who a request is, for `server.call`.
 * - {@link SyncmeshAuth.verifyJoin} is who may open a sync socket onto an organization's room.
 */

/** The syncmesh server as this integration uses it: what `createServer` answers satisfies it. */
export interface SyncmeshNode {
  readonly $grants: Pick<MeshGrants, "issue" | "latest">;
  readonly $mesh: { readonly engine: { readonly peerId: PeerId } };
  readonly hold?: ((room: string) => Promise<void>) | undefined;
  readonly custody?: { readonly peerId: PeerId } | undefined;
}

/** better-auth's database, as the two lookups this integration makes of it. */
interface Adapter {
  findOne<T>(asked: {
    model: string;
    where: { field: string; value: string }[];
  }): Promise<T | null>;
  findMany<T>(asked: { model: string }): Promise<T[]>;
}

/** The auth instance as this integration reads it: a session, and its database. */
export interface AuthLike {
  readonly api: {
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- better-auth's own session type depends on its plugins; `signedIn` below is the parse
    readonly getSession: (asked: { readonly headers: Headers }) => Promise<unknown>;
  };
  readonly $context: Promise<{ readonly adapter: Adapter }>;
}

/** The signed-in person, as better-auth's `user` table holds them. */
const member = z.object({ id: z.string(), name: z.string(), email: z.string() });

/** A person as {@link SyncmeshAuthOptions.claims} is handed them. */
export type Member = z.infer<typeof member>;

/** The two facts read off a session: who, and which organization they are working in. */
const signedIn = z
  .object({
    user: member,
    session: z.object({ activeOrganizationId: z.string().nullish() }),
  })
  .nullable();

export interface SyncmeshAuthOptions {
  /** The partition kind an organization is, as the schema names it: `"org"` makes `org:<id>`. */
  readonly kind: string;
  /** How long a device's grant lasts before the device enrols again. Default one day. */
  readonly validFor?: Temporal.Duration;
  /** The role the server's own node holds in every organization it serves. Default `"owner"`. */
  readonly serverRole?: string;
  /**
   * What a member's grant, and the caller of a request, say about them beside their role. A rule
   * compares a column to one with `claim("name").equals("authorName")`, and a procedure body
   * reads them from `principal.claims`. Default none.
   *
   * @example
   * syncmeshAuth({ kind: "org", claims: (member) => ({ name: member.name }) })
   */
  readonly claims?: (member: Member) => Readonly<Record<string, JsonValue>>;
}

/** What a device is told when it enrols: its grant, and where its organization syncs. */
export interface Enrolment {
  /** The signed grant, base64. The device registers it. */
  readonly grant: string;
  readonly organizationId: string;
  /** The partition the grant names: what a call's scope resolves to. */
  readonly partition: string;
  /** The room to dial. */
  readonly room: string;
  readonly role: string;
}

/** What every device of this server is built with: the one key whose grants it believes. */
export interface SyncConfig {
  readonly issuer: string;
  /** The key the rooms sign their hello with, for a device that pins it. */
  readonly relay: string | null;
}

export interface SyncmeshAuth {
  /** The better-auth plugin: `GET /syncmesh/config` and `POST /syncmesh/enroll`. */
  readonly plugin: BetterAuthPlugin;
  /**
   * Who a request is, for `server.call`: the signed-in member of the session's active
   * organization, with the member's role in that organization. `undefined` for a request with
   * no session, or a session with no organization: nobody.
   */
  readonly caller: (auth: AuthLike, request: Request) => Promise<Caller | undefined>;
  /** `posture.verifyJoin`: a socket onto a room is opened only by a member of that organization. */
  readonly verifyJoin: (auth: AuthLike) => (request: Request, room: string) => Promise<boolean>;
  /**
   * Binds the syncmesh server, which is built after `betterAuth`, and joins its own node to
   * every organization that already exists. Until it is called, enrolment answers 503.
   */
  readonly attach: (server: SyncmeshNode, auth: AuthLike) => Promise<void>;
}

const DEFAULT_VALID_FOR = Temporal.Duration.from({ days: 1 });

/** A member's role as the schema reads it: the first, where better-auth holds several. */
const memberRole = (joined: { readonly role: string }): string =>
  joined.role.split(",")[0]?.trim() ?? joined.role;

const panicUnattached = (): never => {
  throw new APIError("SERVICE_UNAVAILABLE", { message: "sync is starting" });
};

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCodePoint(...bytes));

/**
 * Builds the integration for one server.
 *
 * @example
 * const sync = syncmeshAuth({ kind: "org" });
 * export const auth = betterAuth({ database, plugins: [organization(), sync.plugin] });
 * const server = await createServer({
 *   schema, procedures, storage,
 *   custody: { dataDir, posture: { verifyJoin: sync.verifyJoin(auth) } },
 * });
 * await sync.attach(server, auth);
 * // in a route: server.call(name, input, { caller: await sync.caller(auth, request) })
 */
export function syncmeshAuth(options: SyncmeshAuthOptions): SyncmeshAuth {
  const validFor = options.validFor ?? DEFAULT_VALID_FOR;
  const claims = (who: Member) => options.claims?.(who) ?? {};
  const partition = (organizationId: string): string => `${options.kind}:${organizationId}`;

  let attached: SyncmeshNode | undefined;
  /** The server, or the answer for a request that arrives before it is up. */
  const server = (): SyncmeshNode => attached ?? panicUnattached();

  /** The organizations the server's own node is in, and the grant that lets it write there. */
  const held = new Set<string>();
  const hold = async (organizationId: string): Promise<void> => {
    if (held.has(organizationId)) return;
    const node = server();
    // the node writes in every organization it serves, under one grant it signs for itself
    node.$grants
      .issue({
        account: "server",
        device: node.$mesh.engine.peerId,
        role: options.serverRole ?? "owner",
        partitions: [...held, organizationId].map(partition),
        validFor: Temporal.Duration.from({ days: 365 }),
      })
      .unwrap();
    await node.hold?.(organizationId);
    // only now: an attempt that failed is made again by whoever asks next
    held.add(organizationId);
  };

  const membership = async (adapter: Adapter, userId: string, organizationId: string) =>
    adapter.findOne<{ readonly role: string }>({
      model: "member",
      where: [
        { field: "userId", value: userId },
        { field: "organizationId", value: organizationId },
      ],
    });

  const plugin = {
    id: "syncmesh",
    endpoints: {
      syncConfig: createAuthEndpoint("/syncmesh/config", { method: "GET" }, async (ctx) => {
        const node = server();
        return ctx.json({
          issuer: node.$mesh.engine.peerId,
          relay: node.custody?.peerId ?? null,
        } satisfies SyncConfig);
      }),
      enrollDevice: createAuthEndpoint(
        "/syncmesh/enroll",
        {
          method: "POST",
          body: z.object({ device: z.string(), organizationId: z.string().optional() }),
          use: [sessionMiddleware],
        },
        async (ctx) => {
          const { user, session } = ctx.context.session;
          const organizationId = ctx.body.organizationId ?? session.activeOrganizationId;
          // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the session's extra field is whatever the organization plugin stored
          if (typeof organizationId !== "string")
            throw new APIError("BAD_REQUEST", {
              message: "the session has no active organization",
            });
          const device = parsePeerId(ctx.body.device);
          if (device.isErr())
            throw new APIError("BAD_REQUEST", { message: "device is not a peer id" });
          const joined = await membership(ctx.context.adapter, user.id, organizationId);
          if (joined === null)
            throw new APIError("FORBIDDEN", { message: "not a member of this organization" });

          // A device's id is public, and this endpoint is given no proof of its key: a device
          // signed for one account is never signed for another that names it. The server's own
          // enrolment (`createServer({ auth })`) asks for that proof, and has no such limit.
          const enrolledAs = server().$grants.latest(device.value)?.account;
          if (enrolledAs !== undefined && enrolledAs !== user.id)
            throw new APIError("CONFLICT", {
              message: "this device is enrolled as somebody else",
            });
          await hold(organizationId);
          const role = memberRole(joined);
          const grant = server().$grants.issue({
            account: user.id,
            device: device.value,
            role,
            claims: claims(member.parse(user)),
            partitions: [partition(organizationId)],
            validFor,
          });
          if (grant.isErr())
            throw new APIError("INTERNAL_SERVER_ERROR", { message: grant.error.message });
          return ctx.json({
            grant: toBase64(grant.value),
            organizationId,
            partition: partition(organizationId),
            room: organizationId,
            role,
          } satisfies Enrolment);
        },
      ),
    },
  } satisfies BetterAuthPlugin;

  return {
    plugin,
    caller: async (auth, request) => {
      const who = signedIn.parse(await auth.api.getSession({ headers: request.headers }));
      const organizationId = who?.session.activeOrganizationId;
      if (who === null || organizationId === null || organizationId === undefined) return undefined;
      const { adapter } = await auth.$context;
      const joined = await membership(adapter, who.user.id, organizationId);
      const known = { account: who.user.id, claims: claims(who.user) };
      if (joined === null) return known;
      await hold(organizationId);
      return {
        ...known,
        role: memberRole(joined),
        partitions: [partition(organizationId)],
      };
    },
    verifyJoin: (auth) => async (request, room) => {
      const who = signedIn.parse(await auth.api.getSession({ headers: request.headers }));
      if (who === null) return false;
      const { adapter } = await auth.$context;
      return (await membership(adapter, who.user.id, room)) !== null;
    },
    attach: async (node, auth) => {
      attached = node;
      const { adapter } = await auth.$context;
      const organizations = await adapter.findMany<{ readonly id: string }>({
        model: "organization",
      });
      for (const organization of organizations) await hold(organization.id);
    },
  };
}
