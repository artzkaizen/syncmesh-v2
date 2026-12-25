/**
 * What one constructor needs of another package, and no app needs at all.
 *
 * A subpath rather than a name on the main entry, because the main entry **is** the public surface
 * (book ch. 30): if it is not on that chapter's list, it is not public. `meshApi` was on the main
 * entry once and the cost was not theoretical — a follower tab assembled by hand the surface the
 * leader is handed, so an app had two ways to get a client and only one of them was specified.
 *
 * Its callers are what stands under a client without being one: `openMesh` in this package, and
 * the tests of the packages that carry an api across a port or into a component.
 */
export { meshApi } from "./api.js";
export { procedureHeads } from "./heads.js";
export { watchMoves } from "./moves/watch.js";
export type { ServerStatus, StuckEvent } from "./server-api.js";
export { serverApi, serverApiAs, serverStatus } from "./server-api.js";
export type { OneCopy, OneCopyDeps } from "./one-copy.js";
export { openOneCopy, standingDocs } from "./one-copy.js";
// what a server of several processes is built from (`syncmesh/server`, plan/decisions/D55.md)
export type { RequestDoor } from "./origin.js";
export type { ServerFace } from "./server-face.js";
export type { StatusLedger } from "./device/write.js";
export { announceAuth } from "./server-auth.js";
export { authHooks } from "./auth.js";
export { SECRET_VARIABLE, configuredKey, environment } from "./server-key.js";
export { makeSecret, readSecret, replaceSecret } from "./keys/secret.js";
export { detachDatabase } from "./keys/detach.js";
export { declareRestored } from "./keys/server-keys.js";
export { openRequestDoor } from "./origin.js";
export { mounted } from "./mount.js";
export type { OutsideStore } from "./files/served-bytes.js";
export type { FilesMoved, ServerFiles } from "./files/server-files.js";
export { operatedServer } from "./operations/operated.js";
export { dutyOperations } from "./duties/surface.js";
export type { ActDevices, Erasure, Restriction } from "./duties/surface.js";
export { filesPath } from "./files/address.js";
export { NO_FILES } from "./files/serve.js";
export { answersCan } from "./procedures.js";
export { resolveFace } from "./server-face.js";
export { createWrite as createDeviceWrite } from "./device/write.js";
export { MESH_SURFACES } from "./client.js";
export { remoteAddress } from "./remote.js";
export type { Watch, WatchedChange, WatchedServer, Watcher } from "./watches.js";
export { createWatches } from "./watches.js";
export type { Operate, Operation, Operations, ServerOperations } from "./operations/index.js";
export { adoptRows, countUnadopted, type AdoptionCount } from "./data/adopt.js";
export { followSqlWrites, sqlWriteGuard } from "./data/sql-writes.js";
export type { Imported } from "./data/import.js";
export { ImportError } from "./data/import.js";
export type { OperatedSchema } from "./operations/index.js";
export type { OperatedServer } from "./operations/node.js";
export { dutyAsks, REPEATABLE, operator, serverOperations } from "./operations/index.js";
