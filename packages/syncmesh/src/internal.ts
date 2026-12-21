/**
 * Interim wiring, and no part of the API: what an app must still do by hand until the library
 * does it. A browser's worker and host (step 4) are assembled from these, in one file per app,
 * and each export here is deleted with the step that makes it unnecessary. `httpCarrier` is for
 * a test whose device has no cookie jar of its own.
 *
 * @module
 */
export {
  connectClient,
  createTabPhases,
  hostWorker,
  laterLink,
  openMeshLink,
  serveMesh,
} from "@syncmesh/browser";
export type { ConnectClientOptions, WirePort } from "@syncmesh/browser";
export { httpCarrier, openClient } from "@syncmesh/procedures/device";
export type {
  Carrier,
  ClientCore,
  InterimWiring,
  Router,
  Schedule,
} from "@syncmesh/procedures/device";
export { syncedTables } from "@syncmesh/schema";
export { wasmSqliteDriver } from "@syncmesh/sqlite-wasm";
export { schemaName } from "@syncmesh/storage";
