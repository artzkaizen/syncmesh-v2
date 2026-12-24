export type { ServerLinkOptions } from "./link.js";
export { serverLink } from "./link.js";
// the shared file's words, in one place: what `syncmesh` will export
export { syncSchema } from "./schema.js";
export type { SchemaDb } from "./schema.js";
export { deviceOnly, everyone, partition, personal, ranked, unranked } from "@syncmesh/schema";
export type {
  BodyInput,
  CallInput,
  HandlerFields,
  HttpLine,
  Lines,
  NamesPartition,
  ProcedureHeads,
  ProcedureLines,
  ServerFields,
  User,
} from "./lines.js";
export type { ActivePartitions, ActingFacts, ActingUser } from "./acting.js";
export { partitionField, resolvePartition, resolveUser } from "./acting.js";
export type { Caller } from "./caller.js";
export type {
  AccessOptions,
  Auth,
  AuthAdapter,
  AuthCallbacks,
  AuthHooks,
  AuthUser,
  ServerAccess,
} from "./auth.js";
export { devAuth, noteRemoteAddress } from "./auth.js";
export type { Signer } from "./keys/signer.js";
export { signer } from "./keys/signer.js";
export { accessPath } from "./access/http.js";
export type { AccessAnswer } from "./access/http.js";
export { SECRET_VARIABLE } from "./server-key.js";
export type { CallOptions, ProcedureCall } from "./call.js";
export type { CallOutcome, FailureBody, HttpAnswer } from "./wire.js";
export { NeedsAuth, httpAnswer } from "./wire.js";
export type { HttpFace, ProcedureRoute, ServedRoutes } from "./routes.js";
export { RoutesRefused } from "./routes.js";
export type { OpenApiDocument, OpenApiInfo, OpenApiOperation } from "./openapi.js";
export { REQUEST_ID_HEADER } from "./idempotency.js";
// the log seam is declared with the telemetry it sits beside (`@syncmesh/engine`), and exported
// here too because this is the package a host builds its server from
export type { Log, LogEntry, LogEventName, LogLevel, TraceContext } from "@syncmesh/engine";
export { consoleLog, consoleWarning } from "@syncmesh/engine";
// declared with the mesh options they fill (`@syncmesh/client`), and exported here too because this
// is the package an app builds its client from
export type { PostgresStorage, SqliteStorage, Storage, Trust } from "@syncmesh/client";
export { postgres, sqlite } from "@syncmesh/client";
export type {
  Api,
  ApiMesh,
  AuthorityCall,
  AuthorityDef,
  AuthorityLink,
  CallError,
  CallRoute,
  CanCall,
  DeclaredErrors,
  HttpRoute,
  MutationDef,
  ProcedureDef,
  QueryCall,
  QueryDef,
  QueryMethod,
  ReadAnswer,
  Router,
  ServerHandlers,
  WriteMethod,
  WriteResult,
} from "./api.js";
export { isDef } from "./api.js";
export type { Throwers } from "./errors.js";
export {
  InputInvalid,
  NoActivePartition,
  NoBodyBound,
  NotAllowed,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  SchemaNotSynchronous,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
} from "./errors.js";
export type { Write, WriteLedger } from "./write.js";
export type { Server, ServerFetch, ServerOpenApi, ServerOptions } from "./server.js";
export type { Mounted, ServedAddress } from "./mount.js";
export { createServer } from "./server.js";
export type { Custody, InlineCustody, Serving, Upgrading } from "./custody.js";
