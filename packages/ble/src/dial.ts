import type { DiscoveryOptions } from "@syncmesh/transport";

import { createDiscovery } from "@syncmesh/transport";

/**
 * Discovery in the radio's vocabulary: peers keyed by advertisement hint, found again by the
 * peripheral id the platform hands back.
 *
 * The rule and the bookkeeping live in `@syncmesh/transport` because they are true of every
 * medium that announces — what is BLE's here is only the name of the place a sighting points at.
 */
export { shouldDial } from "@syncmesh/transport";
export type { DiscoveryOptions, Sighting } from "@syncmesh/transport";
export { DEFAULT_TTL_MS } from "@syncmesh/transport";

export function discovery(options: DiscoveryOptions = {}) {
  const seen = createDiscovery<string>(options);
  /** What was last heard from each place: a device that is called something else is not two. */
  const names = new Map<string, string>();
  return {
    ...seen,
    sighted: (hint: string, peripheralId: string): boolean => {
      const before = names.get(peripheralId);
      if (before !== undefined && before !== hint) seen.forget(before);
      names.set(peripheralId, hint);
      return seen.sighted(hint, peripheralId);
    },
    /** How many are heard now, without the ones `linked` says are. */
    others: (linked: (hint: string) => boolean): number => {
      seen.lost(() => false);
      let count = 0;
      for (const [peripheralId, hint] of names) {
        if (seen.where(hint) === undefined) names.delete(peripheralId);
        else if (!linked(hint)) count += 1;
      }
      return count;
    },
    forgetAll: (): void => {
      names.clear();
      seen.forgetAll();
    },
    /** The peripheral id last advertised under a hint — what `connect` takes, and it can change. */
    peripheralFor: seen.where,
  };
}
