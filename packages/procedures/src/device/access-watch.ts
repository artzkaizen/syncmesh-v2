import type { Mesh } from "@syncmesh/client";
import type { Grant } from "@syncmesh/wire";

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
  a.reopen === b.reopen &&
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

/**
 * Follows this device's own access for as long as its copy is open: newer access that arrives over
 * a connection, its end somewhere, and a connection that was refused, which may mean either.
 */
export const watchOwnAccess = (
  mesh: Pick<Mesh, "grants" | "engine" | "transports">,
  live: { readonly onEnded: (listener: () => void) => () => void },
  clock: () => Temporal.Instant,
  told: { readonly follow: (grant: Grant) => void; readonly refused: () => void },
): (() => void) => {
  const offs = [
    mesh.grants.onRegistered(told.follow),
    // the end of this device's access somewhere is followed the same, the moment it is folded
    live.onEnded(() => {
      const own = mesh.grants.latest(mesh.engine.peerId);
      if (own !== undefined) told.follow(own);
    }),
    watchRefusals(mesh, clock, told.refused),
  ];
  return () => {
    for (const off of offs) off();
  };
};
