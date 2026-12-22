import type { AuthStatus } from "@syncmesh/client";
import type { Accessor } from "solid-js";

import { fromExternal } from "./external.js";

export interface SessionSource {
  readonly $auth: {
    readonly status: () => AuthStatus;
    readonly subscribe: (listener: () => void) => () => void;
  };
}

const same = (a: AuthStatus, b: AuthStatus): boolean =>
  a.principal?.account === b.principal?.account &&
  a.principal?.role === b.principal?.role &&
  JSON.stringify(a.principal?.roles) === JSON.stringify(b.principal?.roles) &&
  (a.expiresAt === null
    ? b.expiresAt === null
    : b.expiresAt !== null && a.expiresAt.equals(b.expiresAt));

/**
 * Who is signed in on this device, and until when — `principal: null` when nobody is. The
 * principal is what the issuer signed, never an actor a screen chose. Moves on sign-in, sign-out
 * and a refreshed session, and not otherwise.
 */
export function createSession(client: SessionSource): Accessor<AuthStatus> {
  return fromExternal(
    (notify) => client.$auth.subscribe(notify),
    () => client.$auth.status(),
    same,
  );
}
