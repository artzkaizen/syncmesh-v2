import type { FoldBatch } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Router } from "@syncmesh/procedures";
import type {
  AccessDesk,
  ActiveMode,
  Client,
  ClientOptions,
  OpenCopy,
} from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PresenceMap, Table } from "@syncmesh/schema";

import { createBattery } from "@syncmesh/client";
import { serverLink } from "@syncmesh/procedures";
import {
  assembleClient,
  bearer,
  createPresence,
  dutyOperations,
  meetsOthers,
  perUserClient,
  rememberFiles,
  reopeningOnly,
  tabKeep,
  NO_DUTIES,
  NO_GROUP,
  openTransports,
} from "@syncmesh/procedures/device";

import type { LastingWire } from "./lasting-wire.js";
import type { MeshLink } from "./link.js";
import type { Topic } from "./protocol.js";
import type { RemoteGroup } from "./remote-group.js";
import type { CarrierPort } from "./rendezvous.js";
import type { MeshTab } from "./tabs.js";

import { createAdapterLookup } from "./adapter-lookup.js";
import { clientScope } from "./client-scope.js";
import { followerMeshOver } from "./client.js";
import { NoRendezvous } from "./errors.js";
import { lastUser } from "./last-user.js";
import { openLastingWire } from "./lasting-wire.js";
import { remoteDocuments } from "./remote-docs.js";
import { remoteFiles } from "./remote-files.js";
import { remoteDuties, remoteGroup } from "./remote-group.js";
import { remoteRecovery } from "./remote-members.js";
import { remotePresence } from "./remote-presence.js";
import { standing } from "./standing.js";
import { providedWorker } from "./worker-seat.js";

export type TabClientOptions<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  M extends ActiveMode = "ambient",
> = ClientOptions<R, C, PC> & {
  readonly active?: M;
  /**
   * What starts the worker that holds this origin's copy, where no bundler plugin says. The
   * worker's file is two lines: `serveClient(() => import("./sync"))` from `syncmesh/worker`.
   *
   * @example
   * worker: () => new Worker(new URL("./sync-worker.ts", import.meta.url), { type: "module" })
   */
  readonly worker?: () => CarrierPort;
};

/** What a tab's live reads and write statuses hear after a change of host, which told of nothing between. */
export const everyTable = (schema: { readonly entries: readonly { readonly table: Table }[] }) => {
  const tables = new Set(schema.entries.map((entry) => entry.table.name));
  return (): readonly (readonly [Topic, FoldBatch | null])[] => [
    ["fold", { source: "boot", eventCount: 0, writeTables: tables, writeKeys: new Map() }],
    ["writes", null],
    // what the inspector drew was the host before's: it reads everything again
    ["inspect", null],
  ];
};

/**
 * The whole client in a browser tab, at once (plan/api-redesign.md, 5.5): it starts the worker
 * that holds this origin's copy, or reaches the tab that already holds it, and reads, writes,
 * enrols and reports status through it. When the tab holding the copy goes away another is
 * elected and this client reaches that one by itself.
 */
export function createTabClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(options: TabClientOptions<R, C, PC, M>): Client<R, PC, M> {
  const start = options.worker ?? providedWorker();
  return tabClientFrom(options, (directory, retry) => standing(directory, start, retry));
}

/**
 * {@link createTabClient}, with this page's place among the tabs of a copy handed to it.
 *
 * @param reach Joins the tabs of the copy in a directory, and calls `retry` when this page's own
 *   worker comes to hold it.
 */
export function tabClientFrom<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: TabClientOptions<R, C, PC, M>,
  reach: (directory: string, retry: () => void) => Promise<ResultType<MeshTab, Error>>,
): Client<R, PC, M> {
  const last = lastUser(clientScope(options.name).directory);
  // one copy per person (H24): each is held, elected and reached apart, as two names are
  return perUserClient<R, PC, M, Client<R, PC, M>>({
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    last,
    open: (user, known) => {
      const where = clientScope(options.name, user);
      const wire = openLastingWire({
        open: async (): Promise<ResultType<MeshLink, Error>> =>
          (await reach(where.directory, () => wire.retry())).andThen((tab) => tab.open()),
        // another tab holds the copy and this one cannot reach it: it can once that tab is gone
        mayLift: (failure) => failure instanceof NoRendezvous,
        afterChange: everyTable(options.schema),
      });
      const { client, access } = tabCopyOver(options, wire);
      // the copy nobody is signed in on is held by a worker that may have last heard somebody
      // was: it is told nobody is, before anything it says about who is signed in is read
      const ready = known.signedOut ? access?.signOut().catch(() => undefined) : undefined;
      return { client, access, ready };
    },
  });
}

/**
 * {@link createTabClient} over a wire that is already looking for its host: everything a tab's
 * client is, apart from how this page finds the tab that holds the copy.
 */
export const tabClientOver = <
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: TabClientOptions<R, C, PC, M>,
  wire: LastingWire,
): Client<R, PC, M> => tabCopyOver(options, wire).client;

/**
 * The keeper of access of a group's device, as the tab's client hears it: there is one copy, and
 * it opens again once the call that had it do so has been answered.
 */
const oneCopy = (access: AccessDesk, { whenStill }: RemoteGroup): AccessDesk => {
  const only = reopeningOnly(access);
  return { ...only, subscribe: (listener) => only.subscribe(() => whenStill(listener)) };
};

/** `client.access`, `erase` and `restrict` in a tab: its device's own, where it may be in a group. */
const groupMembers = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  wire: LastingWire,
) => {
  if (!meetsOthers(options, {}))
    return { group: undefined, members: { access: NO_GROUP, ...NO_DUTIES } };
  const group = remoteGroup(wire, wire.onLinked);
  const duties = dutyOperations(options.schema, remoteDuties(wire));
  return { group, members: { access: group.access, ...duties } };
};

/** One copy's client in a tab, with what its device's keeper of access says. */
function tabCopyOver<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  M extends ActiveMode,
>(options: TabClientOptions<R, C, PC, M>, wire: LastingWire): OpenCopy<Client<R, PC, M>> {
  const { schema, url } = options;
  const mesh = followerMeshOver({
    wire,
    schema,
    role: () => wire.role() ?? "follower",
    running: wire.linked,
    onLinked: wire.onLinked,
  });
  // `status.get()` and `devices.get()` are read at any time, not only while something watches:
  // the device's reading is followed for the whole of this client's life
  mesh.status.subscribe(() => undefined);
  let self: PeerId | undefined;
  // the origin's name, and the device's first reading: nothing is drawn as "not heard yet"
  const ready = Promise.all([mesh.selfId(), mesh.heard()]).then(([id]) => {
    self = id;
  });
  // a tab that awaits nothing still must not turn an origin with no copy into an unhandled rejection
  ready.catch(() => undefined);
  const { group, members } = groupMembers(options, wire);
  // a group that shares a key has a keeper of access in the host too: the host is made from the
  // same options, and what it acts as is this tab's to read
  const access: AccessDesk | undefined =
    url === undefined && group === undefined ? undefined : mesh.access();
  const files = remoteFiles(wire, schema.entries, wire.onLinked);
  const core = assembleClient<R, Record<string, never>, M>({
    seat: {
      lazy: {
        current: () => (self === undefined ? undefined : { ...mesh, self }),
        ready,
        schema,
      },
      facts: () => (self === undefined ? undefined : mesh),
      refused: wire.blocked,
      waitingOn: wire.waitingOn,
      onMoved: (listener) => {
        const offLinked = wire.onLinked(listener);
        const offUnlinked = wire.onUnlinked(listener);
        return () => {
          offLinked();
          offUnlinked();
        };
      },
      close: mesh.stop,
    },
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    link: url === undefined ? undefined : serverLink(url, bearer(options.auth?.token)),
    server: () => undefined,
    expectsServer: url !== undefined,
    // a host that keeps no access never answers, and the client reads as it did before
    access,
    keep: tabKeep(url ?? ""),
    explicit: options.active === "explicit",
    // which partitions the server has finished sending is the device's to say
    caught: url === undefined ? undefined : mesh.caught,
    log: options.log,
    files,
  });
  const reach = openTransports(options.transports, undefined);
  const forget = rememberFiles(files);
  const client = {
    ...core,
    close: () => {
      forget();
      return core.close();
    },
    ...members,
    transports: { status: reach.status, request: reach.request },
    // a page has no radio whose battery it could spare
    battery: createBattery(options.battery),
    presence: createPresence<PC>({
      topics: schema.presence,
      active: core.active,
      at: remotePresence<PC>(wire, schema.presence, wire.onLinked),
      // the device is asked as soon as it is reached, and a value set before that waits in the wire
      whenReached: () => () => undefined,
    }),
    files,
    documents: remoteDocuments({
      wire,
      adapterAt: createAdapterLookup(schema, options.documents?.adapters),
      pacing: options.documents?.pacing,
      onLinked: wire.onLinked,
    }),
    recovery: remoteRecovery(wire, wire.onLinked),
    "~inspect": { elsewhere: mesh.inspect },
  };
  return { client, access: group === undefined ? access : access && oneCopy(access, group) };
}
