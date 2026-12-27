import type { PeerId } from "@syncmesh/kernel";

import type { RouteMessage } from "./route-scorer.js";
import type { TransportContext } from "./transport.js";

/**
 * Whether a peer's session is to carry a message. It goes over whichever of its links is best, so it
 * carries what any of them is to carry: the one that began it may not be the one chosen now.
 */
export const sessionCarries = (
  { carries, sessions }: Pick<TransportContext, "carries" | "sessions">,
  first: string,
  peer: PeerId,
  message: RouteMessage,
): boolean => {
  const links = sessions?.get(peer)?.carriers() ?? [first];
  return links.some((link) => carries?.(link, { ...message, to: peer }) !== false);
};
