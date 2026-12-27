import type { Engine, Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { LinkEvent } from "@syncmesh/transport";

import type { Direct } from "./direct.js";

/** A write with its signature, as it travels, takes some such. */
const WRITE_BYTES = 200;
/** Less than this is there before another radio is. */
const MUCH = 100_000;
/** It is reckoned again this often while more comes in. */
const EVERY_MS = 1000;

/**
 * Says what this device still lacks of the writes its neighbours have, as a file that waits is said:
 * where that is much, a faster radio may be worth switching on for it.
 */
export const followWaitingNotes = (deps: {
  readonly direct: Pick<Direct, "peers" | "wants">;
  readonly engine: Pick<Engine, "acks" | "coverage" | "onAcknowledge" | "onFoldBatch">;
  readonly onLinkEvent: (listener: (event: LinkEvent) => void) => Unsubscribe;
}): (() => void) => {
  const { direct, engine } = deps;
  const said = new Set<PeerId>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const lacks = (peer: PeerId): number => {
    const { synced } = engine.coverage();
    let writes = 0;
    for (const [author, seq] of engine.acks().get(peer) ?? [])
      writes += Math.max(0, seq - (synced.get(author) ?? 0));
    return writes * WRITE_BYTES;
  };
  const reckon = (): void => {
    timer = undefined;
    const beside = new Set(direct.peers());
    for (const peer of new Set([...said, ...beside])) {
      const bytes = beside.has(peer) ? lacks(peer) : 0;
      if (bytes >= MUCH) {
        said.add(peer);
        direct.wants(`notes ${peer}`, { awaited: () => false, bytes, from: peer });
      } else if (said.delete(peer)) direct.wants(`notes ${peer}`);
    }
  };
  const soon = (): void => {
    timer ??= setTimeout(reckon, EVERY_MS);
  };
  const offs = [
    engine.onAcknowledge(soon),
    engine.onFoldBatch(({ source }) => {
      if (source === "remote" && said.size > 0) soon();
    }),
    deps.onLinkEvent(soon),
  ];
  return () => {
    clearTimeout(timer);
    for (const off of offs) off();
  };
};
