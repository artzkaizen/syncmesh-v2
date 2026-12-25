/**
 * The worker that holds an origin's copy. `syncmesh()` from `syncmesh/vite` writes this worker
 * and says where it is; an app with no such plugin writes two lines and passes `worker` to
 * `createClient`.
 *
 * @example
 * // src/web/sync-worker.ts
 * import { serveClient } from "syncmesh/worker";
 * serveClient(() => import("./sync"));
 *
 * @module
 */
import { serveClient as serve } from "@syncmesh/browser/worker";

export { provideWorker } from "@syncmesh/browser/worker";

/** What the worker is started with beside the app's module. */
export interface ServeClientOptions {
  /**
   * Lets a page of this origin read the device through `syncmesh/devtools`. For development: any
   * script on the page can then read every row this copy holds.
   */
  readonly inspect?: boolean | undefined;
}

/** Holds this origin's copy, and serves it to every tab: `load` imports the module that calls `createClient`. */
export const serveClient = (load: () => Promise<object>, options: ServeClientOptions = {}): void =>
  serve(load, {
    inspector:
      options.inspect === true
        ? async () => (await import("@syncmesh/devtools")).createInspectorHost
        : undefined,
  });
