import type { Mesh } from "@syncmesh/client";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { applyNotice, revokedAt } from "@syncmesh/engine";
import { RESERVED } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";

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
    grant.partitions.filter((partition) => {
      const at = revokedAt(engine, partition, self);
      return at === undefined || Temporal.Instant.compare(grant.issuedAt, at) > 0;
    });

  return {
    partitions,
    /**
     * Whoever an access names, as who a device acts as under it. Once everything it named has
     * ended, that is somebody with no role anywhere.
     */
    principal: (grant: Grant) => {
      const principal = { account: grant.account, claims: grant.claims };
      const ended = grant.partitions.length > 0 && partitions(grant).length === 0;
      return grant.role === undefined || ended ? principal : { ...principal, role: grant.role };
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
