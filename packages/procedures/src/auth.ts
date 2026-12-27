import type { Logger } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Result } from "@syncmesh/result";
import type { Membership, StandardSchemaV1 } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";

import { panic } from "@syncmesh/result";

import type { ActivePartitions } from "./acting.js";

import { fromThisMachine } from "./remote.js";

export { noteRemoteAddress } from "./remote.js";

type Awaitable<T> = T | Promise<T>;

/** Somebody the app's sign-in knows: their id, and what the schema says is known about a user. */
export type AuthUser<F = unknown> = { readonly id: string } & F;

/**
 * A server's `auth` as two callbacks, for any sign-in: who a request is from, and what they
 * belong to. With callbacks the app calls `server.access.refresh(userId)` where it changes a
 * membership.
 *
 * @example
 * auth: {
 *   user: async (request) => {
 *     const session = await verify(request);
 *     return session && { id: session.userId, name: session.name };
 *   },
 *   memberships: async (user) =>
 *     (await rows(user.id)).map((row) => organization.membership(row.organizationId, row.role)),
 * }
 */
export interface AuthCallbacks<F = unknown> {
  /** Who a request is from; nothing for a request nobody is signed in on. */
  readonly user: (request: Request) => Awaitable<AuthUser<F> | null | undefined | false>;
  readonly memberships: (user: AuthUser<F>) => Awaitable<readonly Membership[]>;
  /** Which partition of each kind the session is working in: what a new tab starts in. */
  readonly active?: (user: AuthUser<F>, request: Request) => Awaitable<ActivePartitions>;
}

/** Withdrawing and re-issuing what the server signed for a user's devices. */
export interface ServerAccess {
  /**
   * Memberships changed: re-issue or narrow that user's devices now. A device is let back in
   * where its access ended with a membership that has since come back, and never where it was
   * revoked.
   */
  readonly refresh: (userId: string) => Promise<void>;
  /**
   * Ends that user's access on every device: the ones they hold it on now are cut off, a device
   * they sign in on later is signed nothing, and no route or connection answers them. With
   * `device`, ends it on that device alone. Neither `refresh` nor asking again undoes either.
   *
   * @returns An error when a named device holds no access for that user, or when the revocation
   *   could not be kept: access was still ended for as long as this server runs.
   */
  readonly revoke: (
    userId: string,
    only?: { readonly device?: PeerId },
  ) => Promise<Result<void, Error>>;
}

/** What an adapter does beside answering the callbacks. Adapter surface. */
export interface AuthHooks {
  /**
   * Hears the auth library change a membership and calls `access.refresh` itself, and hears a
   * session end and says so with `facts.recheck`.
   */
  readonly listen?: (
    access: ServerAccess,
    facts: {
      readonly log: Logger;
      /**
       * That user's sessions changed. The server hangs up on each of their devices, so each asks
       * again who it is: one whose session lives carries on with what it held, and one whose
       * session is gone is told nobody is signed in.
       */
      readonly recheck: (userId: string) => Promise<void>;
      /**
       * That user's account is gone, and what the tables say is theirs goes with it: hidden at
       * once, and destroyed after seven days (`server.erase`). Absent where a server cannot.
       */
      readonly erase?: (userId: string) => Promise<ResultType<void, Error>>;
    },
  ) => Awaitable<() => void>;
  /** Run once when the server starts; throws to refuse the start. */
  readonly start?: (facts: {
    readonly log: Logger;
    readonly production: boolean;
    /** `schema.user`: what the schema says is known about a user beside their id. */
    readonly known?: StandardSchemaV1 | undefined;
  }) => void;
  /** Every partition somebody asks for is theirs, with its top role. */
  readonly everyPartition?: true;
}

/**
 * A server's `auth` as an adapter for the auth library the app uses. It reads a user back by
 * their id alone, so one adapter serves any schema whose user fields it can fill.
 */
export interface AuthAdapter<F = unknown> {
  readonly user: AuthCallbacks<F>["user"];
  readonly memberships: (user: { readonly id: string }) => Awaitable<readonly Membership[]>;
  readonly active?: (
    user: { readonly id: string },
    request: Request,
  ) => Awaitable<ActivePartitions>;
  /** Adapter surface. Not for application code. */
  readonly "~auth": AuthHooks;
}

/**
 * A server's one `auth` option: an adapter, two callbacks, or `devAuth()`. One shape, so the
 * callbacks written inline are typed: an adapter is the callbacks with its hooks beside them.
 */
export interface Auth<F = unknown> extends AuthCallbacks<F> {
  /** Adapter surface. Not for application code. */
  readonly "~auth"?: AuthHooks;
}

/** How long what the server signs for a device stays good. */
export interface AccessOptions {
  /**
   * How long other devices take a device's writes without its access being renewed. It never
   * stops the device writing. Default seven days.
   */
  readonly lifetime?: Temporal.Duration | Temporal.DurationLike;
}

/** What `schema.user` asks for that these fields do not meet, each as `field: why`; none when they do. */
const unmet = <F>(known: StandardSchemaV1 | undefined, fields: F): readonly string[] => {
  const outcome = known?.["~standard"].validate(fields);
  if (outcome === undefined || outcome instanceof Promise) return [];
  return (outcome.issues ?? []).map((issue) => {
    const at = (issue.path ?? []).map((step) => String(isSegment(step) ? step.key : step));
    return at.length === 0 ? issue.message : `${at.join(".")}: ${issue.message}`;
  });
};

/** Whether one step of an issue's path is the object form a Standard Schema may give it in. */
const isSegment = (
  step: PropertyKey | { readonly key: PropertyKey },
): step is { readonly key: PropertyKey } => Object(step) === step;

/**
 * Development sign-in: everyone on this machine is one user, with the top role in every
 * partition they ask for. It answers no other machine, refuses to start in production, and
 * says so in the log at every start.
 *
 * "This machine" is a request whose mount recorded a loopback socket, sent to `localhost` or a
 * loopback address, through no forwarder that names another machine. Served by a mount that
 * records no address, it answers nobody.
 *
 * @param user Who everyone is. Where the schema says more is known about a user than an id,
 *   pass those fields: a server whose schema names some refuses to start without them.
 *
 * @example
 * const server = await createServer({ schema, procedures, storage, auth: devAuth() });
 */
export const devAuth = <F = unknown>(
  // SAFETY: with no fields given, a server whose schema declares some refuses to start, and says which
  user: AuthUser<F> = { id: "dev" } as AuthUser<F>,
): AuthAdapter<F> => ({
  user: (request) => (fromThisMachine(request) ? user : undefined),
  // the server fills in what a device asks for: see `everyPartition`
  memberships: () => [],
  "~auth": {
    everyPartition: true,
    start: ({ log, production, known }) => {
      if (production)
        panic(
          "devAuth() lets anyone in as one user and cannot run in production: give createServer an auth adapter or the user and memberships callbacks",
        );
      const { id: _id, ...fields } = user;
      const lacking = unmet(known, fields);
      if (lacking.length > 0)
        panic(
          `devAuth() makes everyone one user, and the schema says more is known about a user than this one carries: ${lacking.join("; ")}. Say who that user is: devAuth({ id: "dev", … }), with the fields of the schema's \`user\``,
        );
      log.warn(
        "auth.dev",
        `devAuth() is on: every request from this machine is ${user.id}, with the top role everywhere. No other machine is answered.`,
        { fields: { user: user.id } },
      );
    },
  },
});

/** The hooks of an `auth` given as an adapter; none for one given as callbacks. */
export const authHooks = (auth: Auth): AuthHooks => auth["~auth"] ?? {};
