import type { PartitionKey } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { Result } from "@syncmesh/result";

import type { RelayTransportOptions } from "./transport.js";

import { RELAY_PROTOCOL_VERSIONS, SEALED_EVENT_VERSION } from "./frames.js";

const SEALED_ROOM = "sealed-";

/** The name of a room for sealed events, at a relay that knows of its rooms nothing but the name. */
export const sealedRoomName = (room: string): string => `${SEALED_ROOM}${room}`;

/** What such a relay serves a room on: {@link RelayHostOptions.roomVersions} read off the name. */
export const versionsByName = (room: string): readonly number[] | undefined =>
  room.startsWith(SEALED_ROOM) ? [SEALED_EVENT_VERSION] : undefined;

/** A sealed client never advertises compatibility with clear-event rooms. */
export function clientVersions(requested: readonly number[] | undefined, sealed = false) {
  if (!sealed && !requested?.includes(SEALED_EVENT_VERSION))
    return Result.ok(requested ?? RELAY_PROTOCOL_VERSIONS);
  if (requested && (requested.length !== 1 || requested[0] !== SEALED_EVENT_VERSION))
    return Result.err(
      new RangeError(`Sealed partitions require relay version ${SEALED_EVENT_VERSION}`),
    );
  return Result.ok([SEALED_EVENT_VERSION]);
}

/**
 * The versions one connection offers. One that names its partition speaks the sealed version where
 * that partition's kind is sealed; one that carries any partition speaks it where any kind is.
 */
export const linkVersions = (
  { partition, versions }: Pick<RelayTransportOptions, "partition" | "versions">,
  context: Pick<TransportContext, "crypto" | "requiresSealedEvents">,
) =>
  clientVersions(
    versions,
    partition === undefined
      ? context.requiresSealedEvents
      : // SAFETY: a connection is named for the partition whoever dials it put it in
        context.crypto?.requiresSeal?.(partition as PartitionKey),
  );
