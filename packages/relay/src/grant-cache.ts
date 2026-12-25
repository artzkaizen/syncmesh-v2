import type { PeerId } from "@syncmesh/kernel";

import { mergeGrantWires, readGrantOrigin } from "@syncmesh/wire";

/**
 * The grants circulating in one room, one per device — what a joiner is handed on its first
 * catch-up page. Keyed by device and partition rather than by bytes, so a re-issued record
 * *replaces* the one it revokes, and a grant that carries some of a device's partitions leaves
 * what is held of the others. Not a `GrantRegistry` — the relay holds no issuer key and verifies
 * nothing here: a gated room admits only records it has verified.
 */
export interface GrantCache {
  /**
   * Takes a grant and answers whether the room should pass it on: `false` for an echo or for a
   * mint the room has already superseded, which is where those bytes stop. A grant whose core
   * will not decode is passed on uncached — the relay is not the place that judges grants, so
   * it forwards what it cannot read rather than dropping it.
   */
  readonly admit: (wire: Uint8Array) => boolean;
  /** Every wire held, the newest record of each partition per device, in the bytes they arrived as. */
  readonly all: () => readonly Uint8Array[];
  /** Every grant held, by its device. */
  readonly entries: () => readonly { readonly device: PeerId; readonly wire: Uint8Array }[];
  /** The wire held for one device, if any. */
  readonly wire: (device: PeerId) => Uint8Array | undefined;
}

export function createGrantCache(): GrantCache {
  const held = new Map<PeerId, Uint8Array>();
  return {
    admit: (wire) => {
      const origin = readGrantOrigin(wire);
      if (origin.isErr()) return true;
      const { device } = origin.value;
      const current = held.get(device);
      const next = current === undefined ? wire : mergeGrantWires(current, wire);
      if (next === undefined) return false;
      held.set(device, next);
      return true;
    },
    all: () => [...held.values()],
    entries: () => [...held].map(([device, wire]) => ({ device, wire })),
    wire: (device) => held.get(device),
  };
}
