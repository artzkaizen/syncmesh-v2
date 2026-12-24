import type { Principal } from "@syncmesh/engine";
import type { Temporal } from "@syncmesh/temporal";

import { principalWithin } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";

/**
 * Who the user is, and how to prove it (book ch. 14) — the session, as distinct from the grant.
 * `auth` says who the *user* is; a grant says whose *events* peers admit. A device needs both,
 * and confusing them is how "acting as" bugs ship.
 *
 * Application calls never name a principal. A device has one caller, and letting a call site
 * pick one is the bug this shape exists to make unrepresentable.
 */

/** Why the provider is being asked. One callback covers all three, so none can be forgotten. */
export interface SessionAsk {
  readonly reason: "initial" | "refresh" | "expired";
  /** When the current credential dies; `null` where the provider does not say. */
  readonly deadline: Temporal.Instant | null;
}

/** What a provider hands back: who is calling, and until when. */
export interface Session {
  readonly principal: Principal;
  /**
   * This node is the server and acts for itself, not for a person: what it writes names nobody,
   * and the tables' rules, which are the members', do not bind it. An owner's phone holds the
   * same key and is a person's: its writes name them and are judged as theirs.
   */
  readonly server?: true;
  readonly expiresAt: Temporal.Instant | null;
}

/**
 * Supplies the session and refreshes it. **Required at construction** when `auth` is used at
 * all, which is the point: Ditto's equivalent is optional-until-sync-start and throws when it
 * is missing, and a mistake that can only be made at runtime is one a type could have refused.
 */
export type SessionProvider = (ask: SessionAsk) => Promise<Session> | Session;

export interface AuthStatus {
  readonly principal: Principal | null;
  readonly expiresAt: Temporal.Instant | null;
}

export interface Auth {
  /** One source of truth for both session logic and the "expires in 4 min" a screen renders. */
  readonly status: () => AuthStatus;
  /** Swaps the credential and wakes whatever was waiting on one. */
  readonly update: (session: Session) => void;
  /**
   * Drops the session. `then` runs **after** the mesh stops syncing and **before** the
   * credential is cleared, so a purge and a credential-clear cannot interleave with new writes.
   */
  readonly signOut: (options?: { readonly then?: () => Promise<void> | void }) => Promise<void>;
  /** Fires when the session changed — a refresh landed, or it was signed out. */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * The principal every handle acts as by default; `undefined` before the first session.
   *
   * @param partition Answers with the role held in this partition, by its key. Absent, the role is
   *   the one held everywhere, and `roles` says it for each partition where they differ.
   */
  readonly principal: (partition?: string) => Principal | undefined;
  /** Whether the session is the server's own ({@link Session.server}). */
  readonly isServer?: () => boolean;
}

export interface AuthDeps {
  readonly provider?: SessionProvider;
  readonly now: () => Temporal.Instant;
  /** Stops sync before the credential is dropped; the mesh's own `stop`, wired by the caller. */
  readonly stopSync: () => Promise<void>;
  /** This node acts for itself for as long as no session says who is at it. */
  readonly server?: boolean | undefined;
}

export function createAuth(deps: AuthDeps): Auth {
  let held: Session | undefined;
  let serves = false;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of listeners) listener();
  };

  const update = ({ principal, expiresAt, server }: Session): void => {
    // a grant is handed here whole by some callers: what a session keeps is who it names
    const { account, claims, partitions, role, roles, abilities, outer, within } = principal;
    held = {
      principal: omitUndefined({
        account,
        claims,
        partitions,
        role,
        roles,
        abilities,
        outer,
        within,
      }),
      expiresAt,
    };
    serves = server === true;
    changed();
  };

  // the initial ask, if a provider was given: a device with no session simply has no caller
  if (deps.provider !== undefined) {
    void Promise.resolve(deps.provider({ reason: "initial", deadline: null })).then(
      update,
      () => undefined,
    );
  }

  return {
    status: () => ({
      principal: held?.principal ?? null,
      expiresAt: held?.expiresAt ?? null,
    }),
    update,
    signOut: async (options = {}) => {
      // order matters: stop, then the caller's purge, then drop — never the other way round
      await deps.stopSync();
      await options.then?.();
      held = undefined;
      changed();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    isServer: () => (held === undefined ? deps.server === true : serves),
    principal: (partition) => {
      if (held === undefined) return undefined;
      // an expired credential is not a caller: the rules would otherwise read a role nobody holds
      if (
        held.expiresAt !== null &&
        deps.now().epochMilliseconds > held.expiresAt.epochMilliseconds
      )
        return undefined;
      return partition === undefined ? held.principal : principalWithin(held.principal, partition);
    },
  };
}

/**
 * The session, wired: the provider if the app named one, and the stop that runs before the
 * credential is dropped.
 *
 * Assembled here rather than in the mesh because the *order* is the contract — a credential
 * dropped while a link is still carrying is a link carrying on someone's behalf after they
 * signed out — and an order stated in one place cannot be re-decided in another.
 */
export const openAuth = (
  options: { readonly auth?: SessionProvider | undefined; readonly server?: true | undefined },
  now: AuthDeps["now"],
  stopSync: NonNullable<AuthDeps["stopSync"]>,
): Auth => {
  const deps = { now, stopSync, server: options.server };
  if (options.auth !== undefined) Object.assign(deps, { provider: options.auth });
  return createAuth(deps);
};
