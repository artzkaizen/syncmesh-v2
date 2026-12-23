import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import { createHub } from "@syncmesh/engine";
import { createPeerSessions } from "@syncmesh/transport";

/** One message about a file's bytes, and the device that sent it. */
export interface DirectMessage {
  readonly from: PeerId;
  readonly wire: Uint8Array;
}

/**
 * The devices this one is linked to with nobody between, and a way to hand one of them bytes that
 * are no event: what files travel over where no server is in reach.
 */
export interface Direct {
  readonly peers: () => readonly PeerId[];
  /** What the fastest link to one of them carries, in bits a second; nothing where there is no link. */
  readonly bandwidth: (peer: PeerId) => number | undefined;
  /** Sends one message; answers whether it left. */
  readonly send: (peer: PeerId, wire: Uint8Array) => boolean;
  readonly onMessage: (listener: (message: DirectMessage) => void) => Unsubscribe;
}

/** A mesh's peer sessions, and the direct channel over them. */
export function openDirect() {
  const messages = createHub<DirectMessage>();
  const sessions = createPeerSessions((from, wire) => messages.emit({ from, wire }));
  const direct: Direct = {
    peers: sessions.peers,
    bandwidth: (peer) => sessions.get(peer)?.bandwidth(),
    send: (peer, wire) => sessions.get(peer)?.sendFile(wire) ?? false,
    onMessage: messages.subscribe,
  };
  return { sessions, direct };
}
