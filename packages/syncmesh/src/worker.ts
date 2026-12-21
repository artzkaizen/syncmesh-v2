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
export { provideWorker, serveClient } from "@syncmesh/browser/worker";
