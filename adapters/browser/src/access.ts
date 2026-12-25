import type { ActivePartitions } from "@syncmesh/procedures";
import type { AccessDesk, AccessReading } from "@syncmesh/procedures/device";

import type { MeshWire } from "./wire.js";

const UNASKED: AccessReading = { state: "unasked" };
const ABSENT: AccessReading = { state: "absent" };

/**
 * The device's keeper of access as one tab reads and steers it, across the port: what the server
 * last said is pushed, and `refresh`, `work` and `signOut` are asked of the one device.
 *
 * A host that keeps no access answers nothing, and the reading is `absent`.
 *
 * @param onLinked Calls back each time a host is reached, on a wire that outlives its host.
 */
export function remoteAccess(
  wire: MeshWire,
  onLinked?: (listener: () => void) => () => void,
): AccessDesk {
  const listeners = new Set<() => void>();
  let reading = UNASKED;
  const heard = (said: AccessReading | null | undefined): void => {
    reading = said ?? ABSENT;
    for (const listener of listeners) listener();
  };
  const ask = async (verb: string, given?: ActivePartitions | string): Promise<void> =>
    heard(
      await wire.ask<AccessReading | null>({
        kind: "call",
        path: "access",
        args: [verb, given ?? null],
      }),
    );
  // SAFETY: the host sends what its own keeper's `get()` returned
  wire.listen("access", (payload) => heard(payload as AccessReading | null));
  ask("reading").catch(() => undefined);
  // another host keeps its own reading of the same access: what this tab holds is the last one's
  onLinked?.(() => void ask("reading").catch(() => undefined));
  return {
    get: () => reading,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    refresh: () => ask("refresh"),
    work: (active) => ask("work", active),
    hold: (partition, held) => ask(held ? "hold" : "release", partition),
    signOut: () => ask("signOut"),
    acceptKeys: () => ask("acceptKeys"),
  };
}
