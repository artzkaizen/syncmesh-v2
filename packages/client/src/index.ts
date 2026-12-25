export type { AccountWriteError, AccountsConfig, AccountsDeps, MeshAccounts } from "./accounts.js";
export { openAccounts } from "./accounts.js";
export type { Booted, MeshOpenError } from "./boot.js";
export { openMeshEngine } from "./boot.js";
export { MeshStopped, NoDefaultStore } from "./errors.js";
export type { Revision } from "./history.js";
export type { Direct, DirectMessage, RaiseRequest, Want } from "./direct.js";
export type { Battery, BatterySetting, Phone, PhoneState } from "./battery.js";
export { createBattery } from "./battery.js";
export type { Blobs, FetchBlobOptions, PutBlobOptions } from "./blobs.js";
export type { MeshVisibility } from "./visibility.js";
export { BlobNotGranted, BlobQuotaExceeded, NoSuchCapability } from "./blobs.js";
export type { Peer, Topic, Topics, ValueOf } from "./presence.js";
export { rowHistory } from "./history.js";
export type { DeliveredOptions, ReceivedOptions } from "./delivered.js";
export type { SyncedOptions } from "./synced.js";
// what `mesh.synced()` can refuse with, so an app narrowing it needs no import of the transport
export { DurabilityLost } from "@syncmesh/transport";
export type {
  Handle,
  HistoryOptions,
  Mesh,
  MeshSchema,
  MeshSchemaEntry,
  OnOptions,
  RevisionView,
  TxReceipt,
} from "./mesh.js";
// the options `createClient` takes and the storage helpers that fill them; the constructor that
// reads them directly is `createMesh`, at `@syncmesh/client/internal` (D47)
export type { MeshOptions, PostgresStorage, SqliteStorage, Storage, Trust } from "./options.js";
export { postgres, sqlite } from "./options.js";
export type { Fleet, HandleCounts, Inspect, Teardown, TelemetryTap } from "./inspect.js";
export type { OperationsView } from "./operations.js";
export { createLatestRead } from "./latest-read.js";
export { openOperations, operationRefs } from "./operations.js";
export { wireOperations } from "./wired-operations.js";
export type { RecoveryIssue, RecoveryView } from "./recovery.js";
export type { TornIssue } from "./torn.js";
export type { Auth, AuthStatus, Session, SessionAsk, SessionProvider } from "./auth.js";
export { createAuth } from "./auth.js";
export type { DraftSaveOptions, DraftStoreOptions, Drafts } from "./drafts.js";
export { createDrafts, draftsDdl } from "./drafts.js";
export type { StaleOptions } from "./stale.js";
export type { PeerEdge, PeerGraph, Peers } from "./peers.js";
export { createPeers } from "./peers.js";
export type { MeshHealth, MeshStatus, SourceStatus, Status } from "./status.js";
export { createStatus } from "./status.js";
export type {
  Checkpoint,
  ReadCoverage,
  ReadCoverageDeps,
  ReadCoverageView,
} from "./read-coverage.js";
export { LOCAL_ONLY, createReadCoverage } from "./read-coverage.js";
export { openRecovery } from "./recovery.js";
export type {
  MeshSweep,
  StoreSweep,
  SweepCandidate,
  SweepDeps,
  SweepReason,
  SweepOver,
  SweepRefusal,
  SweepReport,
} from "./sweep.js";
export { createSweep, createMeshSweep } from "./sweep.js";
export { createHandleTally } from "./inspect.js";
export type { SyncState } from "./sync-state.js";
export type {
  GrantStanding,
  GrantsRestored,
  IssueError,
  IssueRequest,
  MeshGrants,
} from "./grants.js";
export { DeviceRevoked, NoGrantHeld, createMeshGrants, rememberGrants } from "./grants.js";
export type { ForcedMedium, Forcing, ForcingDeps } from "./forced.js";
export { NoSuchTransport, createForcing, createTransportStandIn } from "./forced.js";
/**
 * The shape `Mesh.onTelemetry` emits, exported because that method's signature already refers to it.
 *
 * A public type that names a type nobody can import is only nameable inside this package: any
 * consumer whose own inferred type touched it hit `TS2883 — the inferred type cannot be named
 * without a reference to 'MeshTelemetry'`, which `@syncmesh/devtools` did on every dts emit. The
 * build printed it and carried on with exit 0, so it sat there being reported and ignored.
 */
export type { MeshTelemetry } from "./telemetry.js";
export type { AppPhase, Knock, MeshShaping, RunningTransports } from "./transports.js";
export { TransportAddFailed, runTransports } from "./transports.js";
export { createGrantKeyRing, createTransportContext } from "./transport-context.js";

export type { DeviceIdentityOptions } from "./identity.js";
export {
  DeviceKeyUnavailable,
  deviceIdentity,
  deviceIncarnation,
  keepDeviceValue,
  readDeviceValue,
} from "./identity.js";
// the vault seam is wire's, where the relay reaches it too (N26); a client app imports it from here
export type {
  CryptoKeyHolder,
  KeyStoreFactory,
  SecretStore,
  SecretStoreVaultOptions,
  SeedVault,
} from "@syncmesh/wire";
export {
  PLAINTEXT_VAULT,
  createIndexedDbKeyHolder,
  createKeyVault,
  createPlaintextVault,
  createSecretStoreVault,
  createWebCryptoVault,
  platformVault,
} from "@syncmesh/wire";
export { WorkspaceUnavailable } from "./workspace-error.js";
export { createAccessVersion, type AccessVersion } from "./access-version.js";
export {
  WorkspaceWriteInterrupted,
  type LockReason,
  type Workspace,
  type WorkspaceOptions,
} from "./workspace.js";
export type { PendingDoc, WorkspaceDoc } from "./protected-doc.js";
export { migrateLocalRecords } from "./migrate-local.js";
export { DeviceOfAnother, GrantClockConflict, GrantPreparationFailed } from "./issue.js";

// the log seam is declared with the telemetry it sits beside (`@syncmesh/engine`), and exported
// here too for the adapters and apps that build on a mesh without naming the engine
export type { Log, LogEntry, LogEventName, LogLevel, TraceContext } from "@syncmesh/engine";
export { consoleLog, consoleWarning } from "@syncmesh/engine";
