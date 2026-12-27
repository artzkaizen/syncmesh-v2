import type { Mesh } from "@syncmesh/client";

import type { Carrier } from "./carrier.js";

import { SERVER_LINK } from "./carrier.js";

/**
 * A device's connections to its server: one per partition its access names, added and removed
 * as that changes, one change at a time.
 */
export function createServerLinks(mesh: Pick<Mesh, "transports" | "engine">, carrier: Carrier) {
  const dialled = new Set<string>();
  let changing: Promise<void> = Promise.resolve();
  let stopped = false;

  const change = async (partitions: readonly string[]): Promise<void> => {
    for (const partition of dialled)
      if (!partitions.includes(partition)) {
        dialled.delete(partition);
        await mesh.transports.remove(`${SERVER_LINK}${partition}`);
      }
    for (const partition of partitions) {
      if (dialled.has(partition) || stopped) continue;
      dialled.add(partition);
      const added = await mesh.transports.add(await carrier.connect(partition));
      if (added.isErr()) throw added.error;
    }
  };

  return {
    /** Connects to exactly these partitions. */
    reach: (partitions: readonly string[]): Promise<void> => {
      changing = changing
        .then(() => change(partitions))
        .catch((cause: unknown) => {
          mesh.engine.log.warn("access.failed", "a connection to the server could not be opened", {
            cause,
          });
        });
      return changing;
    },
    stop: (): void => void (stopped = true),
  };
}
