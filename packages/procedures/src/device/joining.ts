import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";
import type { Identity, SeedVault } from "@syncmesh/wire";

import { deviceIdentity } from "@syncmesh/client";
import { createLogger } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, sha256 } from "@syncmesh/wire";

import type { Router } from "../procedures.js";
import type { HttpCarrierOptions } from "./carrier.js";
import type { GroupReading } from "./group-seat.js";
import type { ClientOptions, InterimWiring } from "./options.js";

import { readGroup } from "../data/export-group.js";
import { openMemory } from "../install-memory.js";
import { roomSealed } from "../sealed-room.js";
import { httpCarrier } from "./carrier.js";
import { enrolling } from "./enrol.js";
import { grouping } from "./groups.js";
import { nearbyChoice } from "./nearby.js";
import { warnRowRules } from "./shared-rules.js";

/** The headers that carry a token an app holds in place of the browser's cookies. */
export const bearer = (token: (() => string) | undefined): HttpCarrierOptions =>
  token === undefined ? {} : { headers: () => ({ authorization: `Bearer ${token()}` }) };

/**
 * The room a group meets in at a relay, which seats whoever knows its name: made from a key only
 * the group knows, so a partition's id alone, which may be a word, does not lead there.
 */
const meetingRoom = (partition: string, mesh: string): string =>
  bytesToHex(sha256(new TextEncoder().encode(`syncmesh room ${mesh} ${partition}`)));

/** Whether a client is a device with no server that is to meet others: one that may be in a group. */
export const meetsOthers = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  { url, access, nearby = false, relay, transports = [] }: ClientOptions<R, C, PC>,
  interim: InterimWiring<R, C, PC>,
): boolean => {
  const handed = interim.session !== undefined || interim.trust !== undefined;
  const meets =
    access !== undefined || nearby !== false || relay !== undefined || transports.length > 0;
  return url === undefined && !handed && interim.refusal === undefined && meets;
};

/** What an owner's phone reads its group from; nothing on a device with no database. */
const groupReading = (
  schema: Parameters<typeof readGroup>[0]["schema"],
  driver: SqlDriver | undefined,
): GroupReading | undefined =>
  driver === undefined
    ? undefined
    : (mesh, partition) =>
        readGroup({ schema, driver, mesh }, parsePartitionKey(partition).unwrap());

/** This install's own key, as the copy that opens over the same database reads it. */
const installKey = (driver: SqlDriver | undefined, vault: SeedVault | undefined) => {
  let read: Promise<Identity> | undefined;
  return (): Promise<Identity> => {
    read ??=
      driver === undefined
        ? Promise.reject(new Error("a group is kept in this device's own database: pass `storage`"))
        : deviceIdentity(driver, vault === undefined ? {} : { vault }).then((key) => key.unwrap());
    return read;
  };
};

/** A device with no server that is to meet others: in a group that shares a key, or that somebody owns. */
export const createGroup = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  interim: InterimWiring<R, C, PC>,
) => {
  const { access, nearby = false, relay, transports = [] } = options;
  if (!meetsOthers(options, interim)) return undefined;
  if (access !== undefined) warnRowRules(options.schema, createLogger(options.log));
  return grouping({
    schema: options.schema,
    memory: openMemory(options.storage?.driver),
    vault: interim.vault,
    shared: access,
    radios: interim.radios,
    transports,
    choice: nearbyChoice(nearby),
    self: installKey(options.storage?.driver, interim.vault),
    clock: options.clock ?? (() => Temporal.Now.instant()),
    read: groupReading(options.schema, options.storage?.driver),
    reach: async (partition, mesh) => {
      if (relay === undefined) return [];
      const { relayTransport, sealedRoomName, webSocketDial } = await import("@syncmesh/relay");
      const met = meetingRoom(partition, mesh);
      // a relay that reads nothing it carries is told by the name which protocol the room speaks
      const room = roomSealed(partition, options.schema.sealedKinds) ? sealedRoomName(met) : met;
      const address = `${relay.replace(/^http/, "ws").replace(/\/+$/, "")}/${room}`;
      return [
        relayTransport({ dial: webSocketDial(address), name: `relay:${partition}`, partition }),
      ];
    },
  });
};

/** The enrolment of a device that keeps its own access: one given a server and handed no session. */
export const createEnrolment = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  interim: InterimWiring<R, C, PC>,
  headers: HttpCarrierOptions,
) => {
  const { url } = options;
  // a device that is handed its trust or its session was enrolled by whoever handed them, and
  // one that can keep no copy has nothing to enrol
  const handed = interim.session !== undefined || interim.trust !== undefined;
  if (url === undefined || handed || interim.refusal !== undefined) return undefined;
  return enrolling({
    carrier: interim.carrier ?? httpCarrier(url, headers),
    driver: options.storage?.driver,
    kinds: options.schema,
    clock: options.clock,
    schedule: interim.schedule,
    owner: interim.copy?.owner,
    server: interim.copy?.server,
    signedOut: interim.copy?.signedOut,
  });
};

/** How a device comes to the keys its copy opens with: from a server, or from a group. */
export type Joining = ReturnType<typeof enrolling> | ReturnType<typeof grouping>;
