import type { Mesh } from "@syncmesh/client";
import type { WirePort } from "@syncmesh/sqlite-wasm";

import type { MeshInspector } from "./inspect.js";

/** Loads what serves this origin's inspector: asked for once somebody opens one. */
export type LoadInspector = () => Promise<(mesh: Mesh) => MeshInspector>;

/**
 * The place a client takes when its module is loaded in the worker that holds an origin's copy:
 * there `createClient` opens the copy and serves it, where in a tab it reaches for one.
 */
export interface WorkerSeat {
  /** Takes the copy in `directory`: every port a tab hands this worker for it goes to `accept`. */
  readonly host: (directory: string, accept: (port: WirePort) => void) => void;
  /** What serves the copy in `directory`, once a client in this worker has taken it. */
  readonly hosting: (directory: string) => ((port: WirePort) => void) | undefined;
  /** Says which copy this worker was started to hold, before the app's module is loaded in it. */
  readonly ask: (directory: string) => void;
  /** The copy this worker was started to hold, where its page has said. */
  readonly asked: () => string | undefined;
  /** What serves an inspector here; absent, every page that opens one is refused. */
  readonly inspector: LoadInspector | undefined;
}

let seat: WorkerSeat | undefined;

/** Marks this thread as the worker that holds a copy; `serveClient` calls it, once. */
export function takeWorkerSeat(inspector?: LoadInspector): WorkerSeat {
  const hosts = new Map<string, (port: WirePort) => void>();
  let wanted: string | undefined;
  seat ??= {
    host: (directory, accept) => void hosts.set(directory, accept),
    hosting: (directory) => hosts.get(directory),
    ask: (directory) => void (wanted = directory),
    asked: () => wanted,
    inspector,
  };
  return seat;
}

/** This thread's seat, on the worker `serveClient` was called in; `undefined` anywhere else. */
export const workerSeat = (): WorkerSeat | undefined => seat;

/** What starts the worker that holds an origin's copy, as a bundler plugin said for this page. */
let source: (() => Worker) | undefined;

/**
 * Says where the worker that holds this origin's copy comes from, for every client made after.
 * `syncmesh()` from `syncmesh/vite` writes this call into the module that makes the client.
 */
export function provideWorker(start: () => Worker): void {
  source = start;
}

/** What {@link provideWorker} was last told. */
export const providedWorker = (): (() => Worker) | undefined => source;
