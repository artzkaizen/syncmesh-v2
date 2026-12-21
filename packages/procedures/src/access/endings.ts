import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Grant } from "@syncmesh/wire";

import { revocations, revokeDevices, revokedAt } from "@syncmesh/engine";
import { Temporal } from "@syncmesh/temporal";

/** One partition a device's access ended in, and the signed record that says so, where it is kept. */
export interface Ended {
  readonly partition: PartitionKey;
  readonly notice?: Uint8Array | undefined;
}

export interface EndingsDeps {
  /** The server's own node: the registry it signs into, and the log a withdrawal is written to. */
  readonly mesh: Pick<Mesh, "grants" | "engine">;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
}

/**
 * Where the server has ended a device's access, read from the log every peer folds, and the
 * writing of an end into it. A grant goes on naming what it named: it is what its device's
 * earlier writes are judged by, so the end is in the log and never in the grant.
 */
export function createEndings(deps: EndingsDeps) {
  const { now, log } = deps;
  const { grants, engine } = deps.mesh;

  /** Whether the server ended this device's access in a partition and has not signed it back in. */
  const withdrawn = (device: PeerId, partition: string): boolean => {
    // SAFETY: a membership's key is `<kind>:<id>` of a kind the schema declares, which is a partition key
    const key = partition as PartitionKey;
    const at = revokedAt(engine, key, device);
    if (at === undefined) return false;
    const held = grants.latest(device);
    return !(
      held !== undefined &&
      held.partitions.includes(key) &&
      Temporal.Instant.compare(held.issuedAt, at) > 0
    );
  };

  /** The partitions a grant still gives its device: the ones it names that the server has not ended since. */
  const live = (held: Grant): readonly PartitionKey[] =>
    held.partitions.filter((partition) => !withdrawn(held.device, partition));

  /** Every partition the server ended for this device and has not signed it back into, with the record. */
  const ended = async (device: PeerId): Promise<readonly Ended[]> => {
    const rows = revocations(engine).filter(
      (row) => row.device === device && withdrawn(device, row.partition),
    );
    return Promise.all(
      rows.map(async (row) => {
        // SAFETY: a revocation's partition is the key it was filed under
        const partition = row.partition as PartitionKey;
        return { partition, notice: await engine.notices?.read(partition, device) };
      }),
    );
  };

  /**
   * Writes, in the log every peer folds, that a device's access to these partitions ended now.
   * One it already ended in is left as it was: writing it again would move the end forward, and
   * take what the device wrote in between.
   */
  const end = async (device: PeerId, partitions: readonly PartitionKey[], reason: string) => {
    const fresh = partitions.filter((partition) => !withdrawn(device, partition));
    const outcomes = await revokeDevices(
      engine,
      fresh.map((partition) => ({ device, partition, reason, at: now() })),
      grants,
    );
    for (const outcome of outcomes)
      if (outcome.status === "failed")
        log.error("access.failed", "the end of a device's access could not be written", {
          cause: outcome.error,
        });
    return fresh;
  };

  return { withdrawn, live, ended, end };
}
