import type { PeerId } from "@syncmesh/kernel";

import type { ConnectionOptions, RelayConnection } from "./connection.js";
import type { LinkSession } from "./secure.js";
import type { RelaySocket } from "./sender.js";
import type { RoomState } from "./state.js";

import { createConnection } from "./connection.js";
import { AUTHORITY_UNAVAILABLE, ACCESS_ENDED } from "./recovery.js";

/** A fail-closed authority decision for a dedicated room. Each socket gets its own lease. */
export interface RoomLease {
  /** True allows this operation. False confirms denial. Undefined means the decision is unavailable. */
  readonly current: () => boolean | undefined;
  /** Call deny on withdrawal or pass "unavailable" on loss of authority. Return a cleanup function. */
  readonly subscribe: (deny: (reason?: "unavailable") => void) => () => void;
}
/** Return "denied" only for a confirmed refusal. Missing decisions are retried with backoff. */
export type RoomAuthorization = (room: string, peer: PeerId) => RoomLease | "denied" | undefined;

/** Guard the actual socket, below Sender's backlog, and both halves of a resumed connection. */
export function protectedConnection(
  raw: RelaySocket,
  state: RoomState,
  options: ConnectionOptions,
  authorize: RoomAuthorization,
  name: string,
) {
  let ended = false;
  let lease: RoomLease | undefined;
  let unsubscribe: (() => void) | undefined;
  let inner: RelayConnection;
  const closed = () => {
    if (ended) return;
    ended = true;
    inner.closed();
    unsubscribe?.();
  };
  const deny = (reason = ACCESS_ENDED) => {
    if (ended) return;
    try {
      closed();
    } finally {
      raw.close(reason);
    }
  };
  const current = () => {
    if (ended) return false;
    try {
      const answer = lease?.current();
      if (answer) return true;
      deny(answer === false ? ACCESS_ENDED : AUTHORITY_UNAVAILABLE);
    } catch {
      deny(AUTHORITY_UNAVAILABLE);
    }
    return false;
  };
  const secured = (session: LinkSession) => {
    try {
      const decision = authorize(name, session.peer);
      if (!decision) return deny(AUTHORITY_UNAVAILABLE);
      if (decision === "denied") return deny();
      lease = decision;
      if (!current()) return;
      unsubscribe = lease.subscribe((reason) =>
        deny(reason === "unavailable" ? AUTHORITY_UNAVAILABLE : ACCESS_ENDED),
      );
      if (ended) unsubscribe();
      else options.onSecured?.(session);
    } catch {
      deny(AUTHORITY_UNAVAILABLE);
    }
  };
  const socket: RelaySocket = {
    // Before the handshake the only permitted output is our public hello.
    send: (bytes) => (!ended && (lease === undefined || current()) ? raw.send(bytes) : "dropped"),
    close: deny,
  };
  inner = createConnection(socket, state, { ...options, onSecured: secured, authorized: current });
  if (options.session) secured(options.session);
  const open = (bytes: Uint8Array) =>
    !ended && (!lease || current()) ? inner.open(bytes) : undefined;
  const replay = (frame: Uint8Array) => {
    if (current()) inner.replay(frame);
  };
  return {
    ...inner,
    open,
    replay,
    closed,
    receive(bytes: Uint8Array) {
      const frame = open(bytes);
      if (frame) replay(frame);
    },
    drain() {
      if (!ended && (!lease || current())) inner.drain();
    },
  };
}
