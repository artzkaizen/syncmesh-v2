/**
 * Interim wiring, and no part of the API: what an app must still do by hand until the library
 * does it. A browser's worker and host (step 4), enrolment (step 3) and the connection to the
 * server (step 5) are assembled from these, in one file per app, and each export here is deleted
 * with the step that makes it unnecessary.
 *
 * @module
 */
export { enrolDevice, fetchSyncConfig } from "@syncmesh/better-auth/client";
export {
  connectClient,
  createTabPhases,
  hostWorker,
  laterLink,
  openMeshLink,
  serveMesh,
} from "@syncmesh/browser";
export type { ConnectClientOptions, WirePort } from "@syncmesh/browser";
export { openClient } from "@syncmesh/procedures/device";
export type { ClientCore, InterimWiring, Router } from "@syncmesh/procedures/device";
export { relayTransport, webSocketDial } from "@syncmesh/relay";
export { syncedTables } from "@syncmesh/schema";
export { wasmSqliteDriver } from "@syncmesh/sqlite-wasm";
export { schemaName } from "@syncmesh/storage";
