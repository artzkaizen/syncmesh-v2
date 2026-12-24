export type { HandlerOptions, ServerCalls } from "./http.js";
export { createHandler, serverCallPath } from "./http.js";
export type { HttpLinkOptions } from "./link.js";
export { httpLink, serverLink } from "./link.js";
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
export type { CallOptions, CallerOptions, ProcedureCall } from "./call.js";
export { createCaller, rememberAnswers } from "./call.js";
export type { CallOutcome, FailureBody, HttpAnswer } from "./wire.js";
export { NeedsAuth, failureBody, httpAnswer } from "./wire.js";
export type { HttpFace, ProcedureRoute, ServedRoutes } from "./routes.js";
export { RoutesRefused, findProcedure, leaves, procedureRoutes, resolveRoutes } from "./routes.js";
export type {
  ContractJson,
  ContractJsonOptions,
  ContractLeaf,
  OpenApiDocument,
  OpenApiInfo,
  OpenApiOperation,
} from "./contract.js";
export { contractJson, openApi } from "./contract.js";
export type { IdempotencyStore, StoredAnswer } from "./idempotency.js";
export {
  DEFAULT_ANSWER_KEEP,
  REQUEST_ID_HEADER,
  memoryIdempotency,
  sqlIdempotency,
} from "./idempotency.js";
// the log seam is declared with the telemetry it sits beside (`@syncmesh/engine`), and exported
// here too because this is the package a host builds its server from
export type { Log, LogEntry, LogEventName, LogLevel, TraceContext } from "@syncmesh/engine";
export { consoleLog, consoleWarning } from "@syncmesh/engine";
export type { QueuedLink, QueuedLinkOptions, QueuedRequest } from "./queue.js";
export { AuthorityQueued, queuedLink } from "./queue.js";
export type { Client } from "./client.js";
export { createClient } from "./client.js";
export type { ClientOptions } from "./options.js";
// declared with the mesh options they fill (`@syncmesh/client`), and exported here too because this
// is the package an app builds its client from
export type { PostgresStorage, SqliteStorage, Storage, Trust } from "@syncmesh/client";
export { postgres, sqlite } from "@syncmesh/client";
export type {
  Api,
  ApiMesh,
  AuthorityCall,
  AuthorityContext,
  AuthorityDef,
  AuthorityHandlers,
  AuthorityLink,
  CallError,
  CallRoute,
  CanCall,
  DeclaredErrors,
  HandlerRun,
  HttpRoute,
  InputChain,
  MutationDef,
  MutationRun,
  OutputChain,
  ProcDef,
  ProcedureBuilder,
  ProcedureDef,
  QueryCall,
  QueryDef,
  QueryMethod,
  QueryRoute,
  QueryRun,
  ReadAnswer,
  RoutedChain,
  RouteMeta,
  Router,
  ServerHandlers,
  WriteMethod,
  WriteResult,
  WriteRoute,
} from "./api.js";
// `meshApi` is deliberately absent: it builds a client out of a mesh, which is `createClient`'s
// job and `connectMesh`'s, not an app's. It lives at `@syncmesh/procedures/internal` for those two.
export { isDef, mutation, procedure, query } from "./api.js";
export { appError } from "./outcome.js";
export type { Throwers } from "./errors.js";
export {
  AuthorityUnreachable,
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
export { watch } from "./watch.js";
export type { Write, WriteLedger } from "./write.js";
export { createWrite } from "./write.js";
export type { Server, ServerFetch, ServerOpenApi, ServerOptions } from "./server.js";
export type { Mounted, ServedAddress } from "./mount.js";
export { createServer } from "./server.js";
export type { Custody, InlineCustody, Serving, Upgrading } from "./custody.js";

export type { ServedReadsOptions } from "./served.js";
export { GRACE, servedReads } from "./served.js";
