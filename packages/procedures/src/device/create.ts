import type { BatterySetting, Mesh } from "@syncmesh/client";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createBattery } from "@syncmesh/client";
import { createLogger } from "@syncmesh/engine";

import type { DutyAsks, DutyOperations } from "../duties/surface.js";
import type { Router } from "../procedures.js";
import type { AccessDesk } from "./access.js";
import type { ActiveKeep } from "./active.js";
import type { ActiveMode } from "./api.js";
import type { HttpCarrierOptions } from "./carrier.js";
import type { ClientCore, SeatFacts } from "./client.js";
import type { GroupAccess } from "./group-types.js";
import type { InspectDoor } from "./inspect-door.js";
import type { Joining } from "./joining.js";
import type { Members } from "./members.js";
import type { ClientOptions, InterimWiring } from "./options.js";
import type { ClientTransports } from "./radios.js";

import { heedActs } from "../duties/heed.js";
import { openFiles } from "../files/open.js";
import { serverLink } from "../link.js";
import { watchMoves } from "../moves/watch.js";
import { tabKeep } from "./active.js";
import { assembleClient } from "./client.js";
import { openDeviceDuties } from "./duties.js";
import { NO_GROUP } from "./group-types.js";
import { bearer, createEnrolment, createGroup, meetsOthers } from "./joining.js";
import {
  createPresence,
  deviceDocuments,
  deviceFiles,
  deviceRecovery,
  rememberFiles,
} from "./members.js";
import { meshOptions, openCopy } from "./open-copy.js";
import { perUserClient, reopeningOnly } from "./per-user.js";
import { openTransports } from "./radios.js";
import { laterCaughtUp, watchCaughtUp } from "./settling.js";

export { bearer } from "./joining.js";
export type { ClientOptions, InterimWiring } from "./options.js";

/** The client `createClient` returns: the procedures, and the members of section 5.5. */
export interface Client<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>
  extends ClientCore<R, M>, Members<PC>, DutyOperations {
  /** With no server: starting a group, letting devices in, and who is in it. */
  readonly access: GroupAccess;
  /** The radios this device reaches others over, and asking its owner to allow them. */
  readonly transports: ClientTransports;
  /** Whether this device would rather be quick or save its battery: a switch for the app's users. */
  readonly battery: BatterySetting;
  /** What `syncmesh/devtools` reads this device through. Not for application code. */
  readonly "~inspect": InspectDoor;
}

/** The client of a device that holds its own copy on this thread. */
export interface DeviceClient<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
> extends Client<R, PC, M> {
  /** Adapter surface. Not for application code. */
  readonly "~mesh": {
    readonly opened: Promise<Mesh<"sqlite", PC>>;
    /**
     * Resolves once the open copy acts as whoever this device already held access for: when a
     * host may begin to serve it, so no tab is first answered as nobody.
     */
    readonly acting: Promise<void>;
    /** The keeper of this device's access, for a host that serves its tabs; none on a device handed its session. */
    readonly access: AccessDesk | undefined;
    /** What `erase` and `restrict` are asked of, for the same host; none outside a group. */
    readonly duties: DutyAsks | undefined;
  };
}

/** What carries a device's `.server()` calls to the server it was given; none where it was given none. */
const reaching = (url: string | undefined, headers: HttpCarrierOptions) =>
  url === undefined ? undefined : serverLink(url, headers);

/** Where a device's active partitions are kept: what it was handed, the tab's own, or beside its key. */
const keeping = (
  keep: ActiveKeep | undefined,
  url: string | undefined,
  enrolment: Joining | undefined,
) => ({
  keep: keep ?? tabKeep(url ?? "") ?? enrolment?.kept,
  restored: keep === undefined ? enrolment?.restored : undefined,
});

/**
 * A device's client over one opening of its copy, for a host that opens it again by itself: what
 * its keeper of access says of that is `reopen`.
 */
export function openClientOnce<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: ClientOptions<R, C, PC> & { readonly active?: M },
  interim: InterimWiring<R, C, PC> = {},
): DeviceClient<R, PC, M> {
  const { session, server, link, windows, keep, refusal, ...rest } = interim;
  const { carrier: _carrier, schedule: _schedule, copy: _copy, ...more } = rest;
  const { radios: _radios, fileStore: _fileStore, ...others } = more;
  const battery = interim.battery ?? createBattery(options.battery);
  const handed = { ...others, battery };
  const { url } = options;
  const headers = bearer(options.auth?.token);
  const group = createGroup(options, interim);
  const enrolment = group ?? createEnrolment(options, interim, headers);
  const copy = openCopy<C, PC>(meshOptions(options, handed, session), enrolment, refusal);
  const reach = openTransports(options.transports, interim.radios);
  const { opened } = copy;
  // whoever a radio reaches is of the same mesh: the key that signs access is what they share
  void opened
    .then((mesh) => {
      heedActs(mesh, createLogger(options.log));
      return reach.join(mesh, group === undefined ? copy.issuer() : group.meets());
    })
    .catch(() => undefined);
  const mesh = copy.current;
  const facts = (): SeatFacts | undefined => {
    const open = mesh();
    return open === undefined ? undefined : { ...open, moves: watchMoves(open) };
  };
  const self = () => {
    const open = mesh();
    return open === undefined ? undefined : { ...open, self: open.engine.peerId };
  };
  // which partitions the server has finished sending, read off the connection each one has
  const caught = laterCaughtUp(opened.then(watchCaughtUp));
  const kept = openFiles(opened, options, interim, headers);
  const files = deviceFiles(kept, options.schema.entries);
  const forget = rememberFiles(files.surface);
  const duties = openDeviceDuties(group, opened, options);
  const core = assembleClient<R, PC, M>({
    seat: {
      lazy: { current: self, ready: opened.then(() => undefined), schema: options.schema },
      facts,
      refused: copy.refused,
      waitingOn: () => enrolment?.waitingOn(),
      stalled: () => enrolment?.waitingOn(),
      close: async () => {
        // before the copy they are read from; one that never opened has none, and is not waited for
        await files.close();
        await copy.close();
      },
    },
    files: files.surface,
    caught: enrolment === undefined ? undefined : caught,
    log: options.log,
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    link: link ?? reaching(refusal === undefined ? url : undefined, headers),
    windows,
    server: () => server,
    expectsServer: url !== undefined || server !== undefined,
    access: enrolment?.desk,
    ...keeping(keep, url, enrolment),
    explicit: options.active === "explicit",
    signOut: async () => (await opened).auth.signOut(),
  });
  const reached = opened.then(() => undefined);
  const acting = reached.then(() => enrolment?.acting());
  // a copy that never opens is said by `status`: unread here, it must not be an unhandled rejection
  acting.catch(() => undefined);
  return {
    ...core,
    ...duties.members,
    close: () => {
      forget();
      duties.close();
      reach.close();
      return core.close().finally(reach.released);
    },
    access: group?.access ?? NO_GROUP,
    transports: { status: reach.status, request: reach.request },
    battery,
    presence: createPresence<PC>({
      topics: options.schema.presence,
      active: core.active,
      at: (partition) => mesh()?.presence(partition),
      whenReached: (listener) => {
        let waiting = true;
        void reached.then(
          () => {
            if (waiting) listener();
          },
          () => undefined,
        );
        return () => {
          waiting = false;
        };
      },
    }),
    files: files.surface,
    documents: deviceDocuments(opened),
    recovery: deviceRecovery(mesh, opened),
    // SAFETY: an inspector reads the names of topics and nothing else of what the app declared
    "~inspect": { here: opened as Promise<Mesh> },
    "~mesh": { opened, acting, access: enrolment?.desk, duties: duties.asks },
  };
}

/**
 * A device's client, with whatever it still has to be handed. `createClient` is this with nothing
 * handed. In a group with no server the copy opens again, by itself, when who signs for the group
 * changes, and this client goes on over it.
 */
export function openClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: ClientOptions<R, C, PC> & { readonly active?: M },
  interim: InterimWiring<R, C, PC> = {},
): DeviceClient<R, PC, M> {
  if (!meetsOthers(options, interim)) return openClientOnce(options, interim);
  const kept = { ...interim, battery: interim.battery ?? createBattery(options.battery) };
  return perUserClient<R, PC, M, DeviceClient<R, PC, M>>({
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    last: { read: () => undefined, write: () => undefined },
    open: () => {
      const client = openClientOnce(options, kept);
      const { access, acting } = client["~mesh"];
      return { client, access: access && reopeningOnly(access), ready: acting };
    },
  });
}

/**
 * This device's client: its own copy of the data, and the app's procedures over it. Returns at
 * once; reads and writes made before the copy is open wait for it.
 *
 * @example
 * export const client = createClient({ schema, procedures, url: "/sync" });
 * export const { api } = client;
 */
export const createClient = <
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: ClientOptions<R, C, PC> & { readonly active?: M },
): DeviceClient<R, PC, M> => openClient(options);
