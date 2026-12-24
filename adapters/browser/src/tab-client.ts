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

import { serverLink } from "@syncmesh/procedures";
import {
  assembleClient,
  bearer,
  createPresence,
  perUserClient,
  rememberFiles,
  tabKeep,
  NO_DUTIES,
  NO_GROUP,
  openNearby,
} from "@syncmesh/procedures/device";
import { Result } from "@syncmesh/result";

import type { LastingWire } from "./lasting-wire.js";
import type { MeshLink } from "./link.js";
import type { Topic } from "./protocol.js";
import type { CarrierPort } from "./rendezvous.js";
import type { MeshTab } from "./tabs.js";

import { createAdapterLookup } from "./adapter-lookup.js";
import { clientScope } from "./client-scope.js";
import { followerMeshOver } from "./client.js";
import { HostWorkerUnavailable, NoRendezvous } from "./errors.js";
import { openLastingWire } from "./lasting-wire.js";
import { remoteDocuments } from "./remote-docs.js";
import { remoteFiles } from "./remote-files.js";
import { remoteRecovery } from "./remote-members.js";
import { remotePresence } from "./remote-presence.js";
import { scopedRendezvous } from "./scoped-rendezvous.js";
import { joinMesh, rendezvousAvailable } from "./tabs.js";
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

const NO_WORKER =
  "nothing says where the worker that holds this origin's copy comes from: add `syncmesh()` from \"syncmesh/vite\" to the bundler's plugins, or pass `worker` to `createClient`";

/** The part of a worker this file reads beyond its port: how it says it could not start. */
interface Failing {
  readonly addEventListener?: (type: "error", listener: (event: ErrorEvent) => void) => void;
}

/** A worker that would not start carries no sentence of its own: this is the one a status draws. */
const explained = (failure: Error): Error =>
  failure instanceof HostWorkerUnavailable
    ? new Error(
        `the worker that would hold this origin's copy could not be started${
          failure.cause instanceof Error ? ` (${failure.cause.message})` : ""
        }: a Content-Security-Policy without worker-src is the usual cause`,
      )
    : failure;

/** One standing in an origin's election per copy and page, however many clients reach for it. */
const standings = new Map<string, Promise<ResultType<MeshTab, Error>>>();
/** Who is told when this page's worker for a copy becomes its holder: the wire that reaches it now. */
const promotions = new Map<string, () => void>();

/**
 * This page's place among the tabs of one copy: its worker started and contending, and its
 * connection to the origin's rendezvous. A worker that fails before it answers is an error here,
 * which is what keeps a script that will not load from being a tab that waits for ever.
 */
function standing(
  directory: string,
  start: (() => CarrierPort) | undefined,
  promoted: () => void,
): Promise<ResultType<MeshTab, Error>> {
  // a copy closed and opened again is reached by a new wire, which is the one to tell from here on
  promotions.set(directory, promoted);
  const held = standings.get(directory);
  if (held !== undefined) return held;
  if (start === undefined) return Promise.resolve(Result.err(new Error(NO_WORKER)));
  const failed = new Promise<ResultType<MeshTab, Error>>((settle) => {
    const watched = (): CarrierPort => {
      const worker: CarrierPort & Failing = start();
      worker.addEventListener?.("error", (event) =>
        settle(
          Result.err(
            new Error(
              `the worker that would hold this origin's copy could not start: ${event.message}`,
            ),
          ),
        ),
      );
      return worker;
    };
    const options = {
      worker: watched,
      scope: directory,
      onPromoted: () => promotions.get(directory)?.(),
    };
    // absent where the browser has no SharedWorker, which `joinMesh` then names as the reason
    if (rendezvousAvailable())
      Object.assign(options, { rendezvous: () => scopedRendezvous(directory) });
    void joinMesh(options).then((joined) => settle(joined.mapError(explained)));
  });
  standings.set(directory, failed);
  return failed;
}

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
  const last = lastUser(clientScope(options.name).directory);
  // with no server nobody signs in: a group names each device by itself, and has one copy here
  const signsIn = options.url !== undefined;
  // one copy per person (H24): each is held, elected and reached apart, as two names are
  return perUserClient<R, PC, M, Client<R, PC, M>>({
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    last,
    open: (user, known) => {
      const where = clientScope(options.name, user);
      const wire = openLastingWire({
        open: async (): Promise<ResultType<MeshLink, Error>> =>
          (await standing(where.directory, start, () => wire.retry())).andThen((tab) => tab.open()),
        // another tab holds the copy and this one cannot reach it: it can once that tab is gone
        mayLift: (failure) => failure instanceof NoRendezvous,
        afterChange: everyTable(options.schema),
      });
      const { client, access } = tabCopyOver(options, wire);
      // the copy nobody is signed in on is held by a worker that may have last heard somebody
      // was: it is told nobody is, before anything it says about who is signed in is read
      const ready = known.signedOut ? access?.signOut().catch(() => undefined) : undefined;
      return { client, access: signsIn ? access : undefined, ready };
    },
  });
}

/** Who last acted in this browser, per copy: whose copy a reload opens before any server answers. */
const lastUser = (directory: string) => {
  const key = `syncmesh:user:${directory}`;
  // SAFETY: `localStorage` where the runtime has one; a browser may also refuse it outright
  const storage = Result.try({
    try: () => (globalThis as { readonly localStorage?: Storage }).localStorage,
    catch: () => undefined,
  }).unwrapOr(undefined);
  let held = Result.try({
    try: () => storage?.getItem(key) ?? undefined,
    catch: () => undefined,
  }).unwrapOr(undefined);
  return {
    read: () => held,
    write: (user: string | undefined): void => {
      held = user;
      // a storage that refuses (a private window, a full quota) leaves it in memory
      return Result.try({
        try: () => (user === undefined ? storage?.removeItem(key) : storage?.setItem(key, user)),
        catch: () => undefined,
      }).unwrapOr(undefined);
    },
  };
};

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
  // a group that shares a key has a keeper of access in the host too: the host is made from the
  // same options, and what it acts as is this tab's to read
  const grouped = options.access !== undefined || options.relay !== undefined;
  const access: AccessDesk | undefined = url === undefined && !grouped ? undefined : mesh.access();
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
  const nearby = openNearby(options.nearby ?? false, undefined);
  const forget = rememberFiles(files);
  const client = {
    ...core,
    close: () => {
      forget();
      return core.close();
    },
    access: NO_GROUP,
    ...NO_DUTIES,
    nearby: { status: nearby.status, request: nearby.request },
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
  return { client, access };
}
