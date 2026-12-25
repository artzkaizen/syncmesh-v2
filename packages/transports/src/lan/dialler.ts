import type { PeerId } from "@syncmesh/kernel";
import type { Backoff } from "@syncmesh/transport";

import { Result } from "@syncmesh/result";

import type { LanAddress, LanStream } from "./network.js";

/** Connects to a device that announced itself, once at a time for each. */
export function createDialler(deps: {
  readonly mayDial: (peer: PeerId) => Promise<boolean>;
  readonly backoff: Backoff;
  readonly connect: (address: LanAddress) => Promise<LanStream>;
  readonly opened: (stream: LanStream, peer: PeerId) => void;
  /** With why, where it was tried; without, where this device's own door would not have it. */
  readonly failed: (peer: PeerId, why?: string) => void;
}) {
  /**
   * Peers this device is dialling right now.
   *
   * Announcements repeat — that is what makes a late arrival findable — so without this, the
   * next one arrives while the first `dial` is still awaiting and opens a second connection
   * to the same device. The far end accepts both and answers on one, and everything written
   * to the other is lost.
   */
  const dialing = new Set<PeerId>();
  return {
    /** How many are being dialled. */
    running: (): number => dialing.size,
    busy: (peer: PeerId): boolean => dialing.has(peer),
    dial: async (peer: PeerId, address: LanAddress): Promise<void> => {
      dialing.add(peer);
      // the cheap refusal: a peer the door will not take is not worth a socket and a handshake
      if (!(await deps.mayDial(peer))) {
        dialing.delete(peer);
        return deps.failed(peer);
      }
      const stream = await Result.tryPromise({
        try: () => deps.connect(address),
        catch: String,
      });
      dialing.delete(peer);
      if (stream.isErr()) {
        deps.backoff.failed(peer);
        return deps.failed(peer, stream.error);
      }
      deps.backoff.succeeded(peer);
      deps.opened(stream.value, peer);
    },
  };
}
