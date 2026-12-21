import type { FoldBatch } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, Client, ClientOptions } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PresenceMap, Table } from "@syncmesh/schema";

import { serverLink } from "@syncmesh/procedures";
import {
  assembleClient,
  bearer,
  createPresence,
  rememberFiles,
  tabKeep,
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
import { remoteFiles, remoteRecovery } from "./remote-members.js";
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
    const options = { worker: watched, scope: directory, onPromoted: promoted };
    // absent where the browser has no SharedWorker, which `joinMesh` then names as the reason
    if (rendezvousAvailable())
      Object.assign(options, { rendezvous: () => scopedRendezvous(directory) });
    void joinMesh(options).then((joined) => settle(joined.mapError(explained)));
  });
  standings.set(directory, failed);
  return failed;
}

/** What a tab's live reads are told after a change of host, which sent none of the folds between. */
export const everyTable = (schema: { readonly entries: readonly { readonly table: Table }[] }) => {
  const tables = new Set(schema.entries.map((entry) => entry.table.name));
  return (): readonly (readonly [Topic, FoldBatch])[] => [
    ["fold", { source: "boot", eventCount: 0, writeTables: tables, writeKeys: new Map() }],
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
  const where = clientScope(options.name);
  const start = options.worker ?? providedWorker();
  const wire = openLastingWire({
    open: async (): Promise<ResultType<MeshLink, Error>> =>
      (await standing(where.directory, start, () => wire.retry())).andThen((tab) => tab.open()),
    // another tab holds the copy and this one cannot reach it: it can once that tab is gone
    mayLift: (failure) => failure instanceof NoRendezvous,
    afterChange: everyTable(options.schema),
  });
  return tabClientOver(options, wire);
}

/**
 * {@link createTabClient} over a wire that is already looking for its host: everything a tab's
 * client is, apart from how this page finds the tab that holds the copy.
 */
export function tabClientOver<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(options: TabClientOptions<R, C, PC, M>, wire: LastingWire): Client<R, PC, M> {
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
    access: url === undefined ? undefined : mesh.access(),
    keep: tabKeep(url ?? ""),
    explicit: options.active === "explicit",
  });
  const files = remoteFiles(wire);
  const forget = rememberFiles(files);
  return {
    ...core,
    close: () => {
      forget();
      return core.close();
    },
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
  };
}
