import type { Hub } from "@syncmesh/engine";

import type { TransportCondition } from "./medium.js";

/**
 * What a framed medium says of itself (book ch. 18): whether it is up, what its own radio says
 * while it is not carrying, and whether a peer its door would admit speaks a newer protocol
 * (plan/api-redesign.md, 15.0 part 1). That last one stays said while this build runs: no
 * reconnect changes what the build speaks.
 */
export function createMediumCondition(
  own: (() => TransportCondition | undefined) | undefined,
  status: Hub<boolean>,
) {
  /** Whether the medium is up, as `onStatus` last said it; `undefined` before it has. */
  let up: boolean | undefined;
  let outdated = false;
  return {
    /** The medium came up or went down. */
    said: (online: boolean): void => {
      up = online;
      status.emit(online);
    },
    /** A peer speaks a newer protocol: said to whoever reads the condition, as it stands now. */
    outdated: (): void => {
      outdated = true;
      status.emit(up ?? true);
    },
    read: (): TransportCondition => {
      if (outdated) return "update-needed";
      return own?.() ?? (up === false ? "temporarily-unavailable" : "ok");
    },
  };
}
