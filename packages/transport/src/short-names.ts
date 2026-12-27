import type { Engine } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { GrantRegistry } from "@syncmesh/wire";

import { bytesToHex, hexToBytes } from "@syncmesh/wire";

/**
 * A device goes by the first six bytes of its name where both ends know it: enough to tell those
 * of one mesh apart. Two that begin alike are nobody's, and the far side is asked to say it whole.
 */
export const SHORT_BYTES = 6;

export const shortName = (peer: PeerId): Uint8Array =>
  hexToBytes(peer.slice(0, 2 * SHORT_BYTES)).unwrap();

/**
 * Who a short name is, among those this device holds the access of or a write by.
 *
 * @param heard Who the far side of the link has named in full.
 */
export const createShortNames = (
  grants: Pick<GrantRegistry, "all">,
  engine: Pick<Engine, "peerId" | "coverage">,
  heard: () => Iterable<PeerId>,
) => {
  const names = new Map<string, PeerId | undefined>();
  const learn = (): void => {
    names.clear();
    const everybody = new Set<PeerId>([
      engine.peerId,
      ...grants.all().map(({ device }) => device),
      ...engine.coverage().synced.keys(),
      ...heard(),
    ]);
    for (const peer of everybody) {
      const short = peer.slice(0, 2 * SHORT_BYTES);
      names.set(short, names.has(short) ? undefined : peer);
    }
  };
  return (short: Uint8Array): PeerId | undefined => {
    const name = bytesToHex(short);
    if (!names.has(name)) learn();
    return names.get(name);
  };
};
