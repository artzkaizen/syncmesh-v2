import type { Logger } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { SessionWatch } from "@syncmesh/transport";

/** What went over one link since it was last said. */
interface Sent {
  frames: number;
  bytes: number;
  measuring: number;
}
const EVERY_MS = 1000;

/**
 * Says over which link each neighbour's changes go, whenever that changes, and once a second how
 * much went over each. Nothing where nobody listens to the log.
 */
export const logTraffic = (log: Logger): SessionWatch | undefined => {
  if (!log.listening) return undefined;
  const over = new Map<PeerId, string>();
  const links = new Map<string, { readonly peer: PeerId; readonly transport: string } & Sent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const say = (): void => {
    timer = undefined;
    for (const { peer, transport, ...sent } of links.values())
      log.debug("mesh.sent", `${String(sent.bytes)} bytes went over ${transport}`, {
        fields: { peer, transport, ...sent },
      });
    links.clear();
  };
  return {
    sent: (peer, transport, bytes, measuring) => {
      const slot = `${transport} ${peer}`;
      const held = links.get(slot) ?? { bytes: 0, frames: 0, measuring: 0, peer, transport };
      links.set(slot, held);
      held.frames += 1;
      held.bytes += bytes;
      if (measuring) held.measuring += bytes;
      timer ??= setTimeout(say, EVERY_MS);
      const before = over.get(peer);
      if (measuring || before === transport) return;
      over.set(peer, transport);
      log.info("mesh.route", `changes go over ${transport} now`, {
        fields: { peer, transport, ...(before !== undefined && { before }) },
      });
    },
  };
};
