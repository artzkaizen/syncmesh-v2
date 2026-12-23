import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { Temporal } from "@syncmesh/temporal";

import type { Router } from "../procedures.js";
import type { HttpCarrierOptions } from "./carrier.js";
import type { ClientOptions, InterimWiring } from "./options.js";

import { openMemory } from "../install-memory.js";
import { httpCarrier } from "./carrier.js";
import { enrolling } from "./enrol.js";
import { grouping } from "./groups.js";

/** The headers that carry a token an app holds in place of the browser's cookies. */
export const bearer = (token: (() => string) | undefined): HttpCarrierOptions =>
  token === undefined ? {} : { headers: () => ({ authorization: `Bearer ${token()}` }) };

/** The enrolment of a device that keeps its own access: one given a server and handed no session. */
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
    reach: async (partition) => {
      if (relay === undefined) return [];
      const { relayTransport, webSocketDial } = await import("@syncmesh/relay");
      const address = `${relay.replace(/^http/, "ws").replace(/\/+$/, "")}/${partition}`;
      return [relayTransport({ dial: webSocketDial(address), name: `relay:${partition}` })];
    },
  });
};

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
