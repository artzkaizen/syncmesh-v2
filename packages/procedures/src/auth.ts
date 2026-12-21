import type { Logger } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Membership } from "@syncmesh/schema";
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
   * Ends that user's access on every device they hold it on, or on the one named, and keeps it
   * ended there: neither `refresh` nor the device asking again signs it anything.
   */
  readonly revoke: (userId: string, only?: { readonly device?: PeerId }) => Promise<void>;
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
    },
  ) => Awaitable<() => void>;
  /** Run once when the server starts; throws to refuse the start. */
  readonly start?: (facts: { readonly log: Logger; readonly production: boolean }) => void;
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

/**
 * Development sign-in: everyone on this machine is one user, with the top role in every
 * partition they ask for. It answers no other machine, refuses to start in production, and
 * says so in the log at every start.
 *
 * "This machine" is a request whose mount recorded a loopback socket, sent to `localhost` or a
 * loopback address, through no forwarder that names another machine. Served by a mount that
 * records no address, it answers nobody.
 *
 * @param user Who everyone is. Pass the fields the schema says are known about a user.
 *
 * @example
 * const server = await createServer({ schema, procedures, storage, auth: devAuth() });
 */
export const devAuth = <F = unknown>(
  // SAFETY: with no fields given, the server refuses to sign for a schema that declares some, and says which
  user: AuthUser<F> = { id: "dev" } as AuthUser<F>,
): AuthAdapter<F> => ({
  user: (request) => (fromThisMachine(request) ? user : undefined),
  // the server fills in what a device asks for: see `everyPartition`
  memberships: () => [],
  "~auth": {
    everyPartition: true,
    start: ({ log, production }) => {
      if (production)
        panic(
          "devAuth() lets anyone in as one user and cannot run in production: give createServer an auth adapter or the user and memberships callbacks",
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
