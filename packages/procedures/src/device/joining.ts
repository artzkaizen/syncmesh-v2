import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, sha256 } from "@syncmesh/wire";

import type { Router } from "../procedures.js";
import type { HttpCarrierOptions } from "./carrier.js";
import type { ClientOptions, InterimWiring } from "./options.js";

import { openMemory } from "../install-memory.js";
import { roomSealed } from "../sealed-room.js";
import { httpCarrier } from "./carrier.js";
import { enrolling } from "./enrol.js";
import { grouping } from "./groups.js";

/** The headers that carry a token an app holds in place of the browser's cookies. */
export const bearer = (token: (() => string) | undefined): HttpCarrierOptions =>
  token === undefined ? {} : { headers: () => ({ authorization: `Bearer ${token()}` }) };

/**
 * The room a group meets in at a relay, which seats whoever knows its name: made from the key that
 * signs the group's access, so a partition's id alone, which may be a word, does not lead there.
 */
const meetingRoom = (partition: string, issuer: string): string =>
  bytesToHex(sha256(new TextEncoder().encode(`syncmesh room ${issuer} ${partition}`)));

/** A device with no server that is to meet others: in a group that shares a key, or that somebody owns. */
export const createGroup = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  interim: InterimWiring<R, C, PC>,
) => {
  const { url, access, nearby = false, relay } = options;
  const handed = interim.session !== undefined || interim.trust !== undefined;
  const meets = access !== undefined || nearby !== false || relay !== undefined;
  if (url !== undefined || handed || interim.refusal !== undefined || !meets) return undefined;
  return grouping({
    schema: options.schema,
    memory: openMemory(options.storage?.driver),
    vault: interim.vault,
    shared: access,
    clock: options.clock ?? (() => Temporal.Now.instant()),
    reach: async (partition, issuer) => {
      if (relay === undefined) return [];
      const { relayTransport, sealedRoomName, webSocketDial } = await import("@syncmesh/relay");
      const met = meetingRoom(partition, issuer);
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
