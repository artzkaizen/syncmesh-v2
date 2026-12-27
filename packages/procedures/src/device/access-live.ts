import type { Mesh } from "@syncmesh/client";
import type { Principal } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { applyNotice, isWithdrawn } from "@syncmesh/engine";
import { ABILITIES, heldAbilities, outerRoles } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";

import type { EndedAccess } from "./access-answer.js";

/**
 * What a device's access still gives it. The server ends access by writing so in the log, from
 * that moment on, and leaves the grant naming what it named: the grant is what this device's
 * earlier writes are judged by, wherever they arrive later.
 *
 * @param server The key this device recorded as its server's: the only one whose word ends access.
 */
export function createLiveAccess(mesh: Pick<Mesh, "engine">, server: PeerId) {
  const { engine } = mesh;
  const self = engine.peerId;

  /** The partitions a grant names that the server has not ended for this device since it was issued. */
  const partitions = (grant: Grant): readonly PartitionKey[] =>
    grant.partitions.filter((partition) => !isWithdrawn(engine, grant, partition, self));

  return {
    partitions,
    /**
     * Whoever an access names, as who a device acts as under it: the partitions it still gives
     * them, with the role held in each, and nothing of one where it has ended.
     */
    principal: (grant: Grant): Principal => {
      const { account, claims, role } = grant;
      const live = new Set<string>(partitions(grant));
      const still = <T>(held: Readonly<Record<string, T>>) =>
        Object.fromEntries(Object.entries(held).filter(([partition]) => live.has(partition)));
      const [roles, abilities, outer] = [
        still(grant.roles),
        still(grant.abilities),
        still(grant.outer),
      ];
      const within = grant.within
        .filter((each) => each.endedAt === undefined)
        .map(({ partition, of, role: inside, claims: vouched }) => ({
          partition,
          of,
          role: inside,
          ...(Object.hasOwn(vouched, ABILITIES) && {
            abilities: heldAbilities(vouched).map(String),
          }),
          outer: outerRoles(vouched),
        }));
      const ended = grant.partitions.length > 0 && live.size === 0;
      return role === undefined || ended
        ? { account, claims, partitions: [...live], roles, abilities, outer, within }
        : { account, claims, partitions: [...live], role, roles, abilities, outer, within };
    },
    /**
     * Folds the server's signed word that this device's access ended somewhere. From then on the
     * device refuses its own writes there, and drops what it held of it.
     */
    take: async (ended: readonly EndedAccess[]): Promise<void> => {
      for (const { partition, notice } of ended) {
        if (notice === undefined) continue;
        const applied = await applyNotice(
          engine,
          { authority: server, device: self, partition },
          notice,
        );
        if (applied.isErr())
          engine.log.warn(
            "access.failed",
            `the server's record that this device's access to ${partition} ended could not be applied`,
            { cause: applied.error },
          );
      }
    },
    /** Calls `listener` when the end of somebody's access is folded: this device's may be among them. */
    onEnded: (listener: () => void): (() => void) =>
      engine.onFoldBatch((batch) => {
        if (batch.writeTables.has(RESERVED.revocations)) listener();
      }),
  };
}
