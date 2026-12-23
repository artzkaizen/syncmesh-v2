import type { Mesh } from "@syncmesh/client";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { isWithin, parsePartitionKey } from "@syncmesh/kernel";

import type { ActivePartitions } from "../acting.js";
import type { rememberAccess } from "./access-kept.js";
import type { createLiveAccess } from "./access-live.js";

import { workingKeys } from "../access/choice.js";

interface OpenedDeps {
  readonly mesh: Pick<Mesh, "grants">;
  readonly live: Pick<ReturnType<typeof createLiveAccess>, "partitions">;
  readonly self: PeerId;
  readonly kept: Pick<ReturnType<typeof rememberAccess>, "hold">;
  readonly kinds: Parameters<typeof workingKeys>[1];
}

/**
 * The partitions a device holds by a role held around them. Such access covers every one there
 * is, and a device holds only the ones its person opened.
 */
export function createOpened({ mesh: { grants }, live, self, kept, kinds }: OpenedDeps) {
  const isCovered = (partition: PartitionKey): boolean =>
    grants
      .latest(self)
      ?.within.some(
        (each) => each.endedAt === undefined && isWithin(partition, each.partition, each.of),
      ) === true;
  /** Holds one from now on, or lets it go. One the device has by name is held as long as it has it. */
  const hold = async (partition: string, held: boolean): Promise<void> => {
    const key = parsePartitionKey(partition).unwrapOr(undefined);
    if (key === undefined || (held && !isCovered(key))) return;
    // opened first: access that covers it names it from here, and is followed as any other
    if (held) grants.open([key]);
    else grants.close([key]);
    await kept.hold(key, held);
  };
  return {
    hold,
    /** Opens the ones somebody is working in, and says whether this device's access covers them all. */
    work: async (active: ActivePartitions): Promise<boolean> => {
      const working = workingKeys(active, kinds);
      for (const key of working) await hold(key, true);
      const own = grants.latest(self);
      const held = own === undefined ? [] : live.partitions(own);
      return working.every((key) => held.some((each) => each === key));
    },
  };
}
