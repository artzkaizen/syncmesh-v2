import type { LinkEvent } from "@syncmesh/transport";
import type { Accessor } from "solid-js";

import { createSignal, getOwner, onCleanup } from "solid-js";

export interface LinksSource {
  readonly $transports: {
    readonly onLinkEvent: (listener: (event: LinkEvent) => void) => () => void;
  };
}

/** Enough to explain a session; a device diagnosing a radio does not need its whole history. */
const DEFAULT_KEPT = 50;

/**
 * The last `keep` link-level facts, newest first — the story a status badge is the last line of
 * ("nobody found", "turned away at the door", "a dial that never connected"…).
 */
export function createLinkEvents(
  client: LinksSource,
  keep = DEFAULT_KEPT,
): Accessor<readonly LinkEvent[]> {
  const [events, setEvents] = createSignal<readonly LinkEvent[]>([]);
  const off = client.$transports.onLinkEvent((event) =>
    setEvents((held) => [event, ...held].slice(0, keep)),
  );
  if (getOwner() !== null) onCleanup(off);
  return events;
}
