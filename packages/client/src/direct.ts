import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { PeerSessionOptions } from "@syncmesh/transport";

import { createHub } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";
import { createPeerSessions } from "@syncmesh/transport";

/** One message about a file's bytes, and the device that sent it. */
export interface DirectMessage {
  readonly from: PeerId;
  readonly wire: Uint8Array;
}

/** A device asks for one of this device's radios, by the name both know it by. */
export interface RaiseRequest {
  readonly from: PeerId;
  readonly name: string;
  /** What it takes to join, from a device that already opened something. */
  readonly invitation?: Uint8Array;
  /** It answers that it cannot do what it was asked, or not now. */
  readonly declined?: boolean;
}

/** Something that waits to be brought from a device beside this one. */
export interface Want {
  readonly bytes: number;
  /** The device that has it. */
  readonly from: PeerId;
  /** Whether a person waits for it now: they asked for it, or a screen shows it. */
  readonly awaited: () => boolean;
}

/** An invitation to nothing: how a device says that it cannot. */
const DECLINED = new Uint8Array(0);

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
  /** Told that a link to a device stopped answering while it has another: what was asked over it is asked again. */
  readonly onRerouted: (listener: (peer: PeerId) => void) => Unsubscribe;
  /** The devices whose link over one medium does not answer, or so late that it is of no use. */
  readonly silent: (medium: string) => ReadonlySet<PeerId>;
  /** Told each time a link is of no use any more, or is again, whatever others there are. */
  readonly onSilent: (listener: () => void) => Unsubscribe;
  /**
   * Says what waits to be brought from a device beside this one, by a name of the caller's; nothing
   * says that it does not wait any more. Whether a faster radio is worth switching on for it is
   * decided by whoever listens.
   */
  readonly wants: (name: string, want?: Want) => void;
  readonly wanted: () => readonly Want[];
  readonly onWanted: (listener: () => void) => Unsubscribe;
  /** Asks a device to switch one of its radios on; answers whether that left. */
  readonly raise: (peer: PeerId, name: string, invitation?: Uint8Array) => boolean;
  /** Tells a device that asked for a radio that it will not come. */
  readonly decline: (peer: PeerId, name: string) => void;
  readonly onRaise: (listener: (asked: RaiseRequest) => void) => Unsubscribe;
}

/** A mesh's peer sessions, and the direct channel over them. */
export function openDirect(options: PeerSessionOptions = {}) {
  const messages = createHub<DirectMessage>();
  const rerouted = createHub<PeerId>();
  const raises = createHub<RaiseRequest>();
  const wants = createHub<void>();
  const silences = createHub<void>();
  const waiting = new Map<string, Want>();
  const sessions = createPeerSessions(
    (from, wire) => messages.emit({ from, wire }),
    (peer) => rerouted.emit(peer),
    (from, name, invitation) =>
      raises.emit(
        invitation?.length === 0
          ? { from, name, declined: true }
          : { from, name, ...omitUndefined({ invitation }) },
      ),
    { ...options, onSilent: silences.emit },
  );
  const direct: Direct = {
    peers: sessions.peers,
    bandwidth: (peer) => sessions.get(peer)?.bandwidth(),
    send: (peer, wire) => sessions.get(peer)?.sendFile(wire) ?? false,
    onMessage: messages.subscribe,
    onRerouted: rerouted.subscribe,
    silent: sessions.silent,
    onSilent: silences.subscribe,
    wants: (name, want) => {
      if (want !== undefined) waiting.set(name, want);
      else if (!waiting.delete(name)) return;
      wants.emit();
    },
    wanted: () => [...waiting.values()],
    onWanted: wants.subscribe,
    raise: (peer, name, invitation) => sessions.get(peer)?.raise(name, invitation) ?? false,
    decline: (peer, name) => void sessions.get(peer)?.raise(name, DECLINED),
    onRaise: raises.subscribe,
  };
  return { sessions, direct };
}
