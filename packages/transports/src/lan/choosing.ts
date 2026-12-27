import type { PeerId } from "@syncmesh/kernel";
import type { Backoff, Need } from "@syncmesh/transport";

import { isWorthDialling, readNeed, shouldDial } from "@syncmesh/transport";

import type { LanAddress } from "./network.js";

/** A device that fills up says so once, and not at each link on the way there. */
const SETTLE_MS = 100;
/**
 * A device that has room is heard by everybody at once. Each waits a moment of its own before it
 * dials, and by then most have heard that the places are taken.
 */
const SPREAD_MS = 300;

/** Whom a device links to, of all it hears on a network: a few, and not everybody. */
export const createChoosing = (deps: {
  readonly self: PeerId;
  readonly most: number;
  /** How many links it has or is making. */
  readonly links: () => number;
  readonly linkedTo: (peer: PeerId) => boolean;
  readonly backoff: Pick<Backoff, "ready">;
  readonly dial: (peer: PeerId, address: LanAddress) => void;
  /** How it stands with its links changed, and the others should hear of it. */
  readonly changed: () => void;
  readonly spreadMs?: number | undefined;
}) => {
  const { self, most, links, linkedTo, spreadMs = SPREAD_MS } = deps;
  const heard = new Map<PeerId, { readonly need: Need; readonly address: LanAddress }>();
  const waiting = new Map<PeerId, ReturnType<typeof setTimeout>>();
  let said = readNeed(links(), most);
  let settling: ReturnType<typeof setTimeout> | undefined;

  /** By what was heard last, whether this device is to dial it now. */
  const isMine = (peer: PeerId): LanAddress | undefined => {
    const there = heard.get(peer);
    if (there === undefined || linkedTo(peer) || !deps.backoff.ready(peer)) return undefined;
    if (!isWorthDialling(links(), most, there.need)) return undefined;
    // both look for somebody: the other end dials, and we accept when it does
    if (there.need === "wants" && !shouldDial(self, peer)) return undefined;
    return there.address;
  };
  const go = (peer: PeerId): void => {
    waiting.delete(peer);
    const address = isMine(peer);
    if (address !== undefined) deps.dial(peer, address);
  };
  return {
    need: (): Need => readNeed(links(), most),
    heard: (peer: PeerId, address: LanAddress, need: Need): void => {
      heard.set(peer, { address, need });
      if (waiting.has(peer) || isMine(peer) === undefined) return;
      if (spreadMs === 0) return go(peer);
      waiting.set(
        peer,
        setTimeout(() => go(peer), Math.random() * spreadMs),
      );
    },
    /** Nothing was heard of it for a while. */
    gone: (peer: string): void => {
      for (const known of heard.keys()) if (known === peer) heard.delete(known);
    },
    /** Everybody who is heard. */
    all: (): Iterable<PeerId> => heard.keys(),
    /** How many are heard that it holds no link to. */
    others: (): number => [...heard.keys()].filter((peer) => !linkedTo(peer)).length,
    /** A link was made or ended. */
    counted: (): void => {
      settling ??= setTimeout(() => {
        settling = undefined;
        const now = readNeed(links(), most);
        if (now !== said) deps.changed();
        said = now;
      }, SETTLE_MS);
    },
    stop: (): void => {
      clearTimeout(settling);
      for (const timer of waiting.values()) clearTimeout(timer);
      waiting.clear();
    },
  };
};
