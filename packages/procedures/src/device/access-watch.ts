import type { Mesh } from "@syncmesh/client";

import { Temporal, durationMs } from "@syncmesh/temporal";
import { createBackoff } from "@syncmesh/transport";

import type { AccessReading } from "./access.js";

import { SERVER_LINK } from "./carrier.js";

/** How soon a question that failed is asked again, and the longest it is left. */
export const RETRY = {
  first: Temporal.Duration.from({ seconds: 1 }),
  most: Temporal.Duration.from({ minutes: 5 }),
};
/** The least time between two questions a dropped connection causes. */
export const SPACING = Temporal.Duration.from({ seconds: 1 });

const sameReading = (a: AccessReading, b: AccessReading): boolean =>
  a.state === b.state &&
  a.user === b.user &&
  a.partitions === b.partitions &&
  JSON.stringify(a.active) === JSON.stringify(b.active);

/** What the server last said, kept: told to whoever watches when it says something else. */
export const createReading = (first: AccessReading) => {
  const listeners = new Set<() => void>();
  let reading = first;
  return {
    get: (): AccessReading => reading,
    say: (next: AccessReading): void => {
      if (sameReading(reading, next)) return;
      reading = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
};

/**
 * Calls `refused` when a connection to the server was closed or refused, which may mean this
 * device's access changed. One that goes on being refused is told of less and less often, a
 * second later, then two, up to minutes, until it proves itself.
 */
export const watchRefusals = (
  mesh: Pick<Mesh, "transports">,
  clock: () => Temporal.Instant,
  refused: () => void,
): (() => void) => {
  const pacing = createBackoff({
    now: () => clock().epochMilliseconds,
    firstMs: durationMs(SPACING),
    maxMs: durationMs(RETRY.most),
  });
  return mesh.transports.onLinkEvent((event) => {
    if (!event.transport.startsWith(SERVER_LINK)) return;
    if (event.kind === "proven") return pacing.succeeded(event.transport);
    if (event.kind === "dropped" || !pacing.ready(event.transport)) return;
    pacing.failed(event.transport);
    refused();
  });
};
