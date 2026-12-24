export type {
  PostgresDriver,
  SqlDialect,
  SqlDriver,
  SqlRow,
  SqlValue,
  SqliteDriver,
} from "./driver.js";
export type { AsyncSqliteBinding, BoundSqlValue, SqliteBinding } from "./sqlite-driver.js";
export { asyncSqliteDriver, bindSqlite, sqliteDriver } from "./sqlite-driver.js";
export { sqlEventStore, sqliteEventStore, type SqlEventStoreOptions } from "./event-store.js";
export { sqlDocStore, type SqlDocStoreOptions } from "./doc-store.js";
export { LogCorrupt } from "./local-log.js";
export { overwritePlaintext } from "./overwrite.js";
export type {
  OperationOutcome,
  OperationRefusal,
  OperationRow,
  OperationStore,
  OperationStoreOptions,
  ReceiptRow,
  RefusalRow,
  VouchRow,
} from "./operation-store.js";
export { operationStore } from "./operation-store.js";
export { openCaptureMarks } from "./capture-marks.js";
export type { ArrivedEvent, WatchLog } from "./watch-log.js";
export { openWatchLog } from "./watch-log.js";
export type { StoreLock } from "./lock.js";
export { acquireStoreLock, StoreLocked } from "./lock.js";
export type {
  LocalStorageEventStoreOptions,
  LocalStorageLike,
  OpenedLocalLog,
} from "./local-storage.js";
export { localStorageEventStore } from "./local-storage.js";
export {
  sqlStateStore,
  sqliteStateStore,
  type SqlStateStoreOptions,
  type SqliteStateStoreOptions,
} from "./state-store.js";
/** The record codec moved to `@syncmesh/wire`, where the other codecs live; re-exported here for the stores that write it. */
export { MalformedRecord, decodeRecord, encodeRecord } from "@syncmesh/wire";
export type { GrantStore } from "./grant-store.js";
export { memoryGrantStore, sqlGrantStore } from "./grant-store.js";
export type {
  OpenStoresOptions,
  ScopedStoreSet,
  ScopedStores,
  ScopedStoresOptions,
  StoreScope,
  Stores,
} from "./open-stores.js";
export {
  attachLog,
  lockPath,
  schemaName,
  statePath,
  openStores,
  scopedStores,
  storeFiles,
  storeName,
} from "./open-stores.js";
export { DetachRefused, detachScope } from "./detach.js";
export { NoIntegrityCheck, verifyLog } from "./integrity.js";
export type { RowSync } from "./row-sync.js";
export {
  ROW_SYNC_NOUN,
  ackedTableName,
  rowSyncTableName,
  rowOperationIdSql,
  rowSyncDdl,
  rowSyncTable,
  rowSyncStateSql,
} from "./row-sync.js";
export type { BudgetReport, StorageBudget } from "./budget.js";
export { sweepBudget } from "./budget.js";
export type { CaptureOptions } from "./capture.js";
export { captureChanges, captureDdl, installCapture, tableDdl } from "./capture.js";
export type { StrictCapture } from "./guard.js";
export { installGuard } from "./guard.js";
export type { StagedChangeSource, StagedOptions } from "./staged.js";
export { STAGED_EVERY, stagedChangeSource } from "./staged.js";
export type { Projection, ProjectionOptions } from "./projection.js";
export { tablesProjection } from "./projection.js";
export type { BlobError, BlobHash, BlobStore } from "./blob.js";
export type { BlobHome, BlobHomes } from "./blob-homes.js";
export { memoryBlobHomes, sqlBlobHomes } from "./blob-homes.js";
export type { BlobLedger, BlobLedgerState, BlobRow, BlobWindow } from "./blob-ledger.js";
export { joinBlobRows, laterStamp, memoryBlobLedger, sqlBlobLedger } from "./blob-ledger.js";
export {
  BlobCorrupt,
  BlobNotFound,
  BlobNotGranted,
  BlobQuotaExceeded,
  BlobTimeout,
  BLOB_HASH_HEX,
  blobNamesIn,
  blobHash,
  isBlobHash,
  memoryBlobStore,
  sqlBlobStore,
  verifyBlob,
} from "./blob.js";
export type { Compiled, CompileOptions } from "./read-filter.js";
export { columnScalarKind } from "./read-filter.js";
export { columnSql, sqlIdentifier } from "./identifiers.js";
export { partitionPlace, relationSql } from "./partition-place.js";
export { rowKeySql } from "./row-key.js";
export { readPlaces } from "./row-places.js";
export type { PrincipalStatement, RlsOptions } from "./rls.js";
export { installRls, principalSettings, rlsDdl } from "./rls.js";
export type { ServedManifest, ServedReadDdlOptions } from "./served-rls.js";
export {
  SERVED,
  SERVED_READ_TIMEOUT,
  servedReadDdl,
  servedReadSettings,
  servedView,
} from "./served-rls.js";
export { inTransaction, onConnection, turnTakingDriver } from "./sql.js";
export { compileField, compileRead } from "./read-filter.js";
export type {
  TxReceipt,
  Write,
  WriteError as SqlWriteError,
  WriteLabel,
  WriteOptions as SqlWriteOptions,
  WriterDeps,
} from "./writer.js";
export { createWriter } from "./writer.js";

export {
  ATTACHED_LOG,
  LOG_TABLES,
  STATE_TABLES,
  logPlacement,
  logTable,
  stateTable,
} from "./dialect.js";
export type { LogPlacement } from "./driver.js";
export { sqlEpochStore } from "./epoch-store.js";

export { sqlNoticeArchive } from "./notice-store.js";

export { OldLogLayout, eventRoom, installServerLog, readLogEpoch } from "./server-log.js";
export type { RefusedWrite } from "./room-judge.js";
export type { OpenedRoomLog, ServerRooms, ServerRoomsOptions } from "./room-store.js";
export { openServerRooms } from "./room-store.js";
export type { StandingDocs } from "./room-docs.js";
export type { Dropped, WaitingBudget, WaitingStore } from "./waiting-store.js";
export { WAITING_BUDGET, openWaitingStore } from "./waiting-store.js";
export type { AnswerRow, AnswerStore, AnswerStoreOptions } from "./answer-store.js";
export { answerStore } from "./answer-store.js";
export type { CarriedAnswerOptions, CarriedAnswerStore } from "./carried-answers.js";
export { MOST_CARRIED_ANSWERS, carriedAnswerStore } from "./carried-answers.js";
export type { BlankLog } from "./blank-log.js";
export { createBlankLog } from "./blank-log.js";

// the log seam is the engine's; a driver package that depends on storage alone reports through it
export type { Log, LogEntry } from "@syncmesh/engine";
export { consoleLog, consoleWarning } from "@syncmesh/engine";
export type { Unadopted, UnadoptedRow } from "./unadopted.js";
export { openUnadopted } from "./unadopted.js";
export type { StandingRow } from "./standing-rows.js";
export { readStanding } from "./standing-rows.js";
export { attempt } from "./sql.js";
export { laterDriver } from "./later-driver.js";
export type { FileStore } from "./file-store.js";
export { FILE_PART, memoryFileStore, sqlFileStore } from "./file-store.js";
export type { NamedAbout, NamedFile } from "./named-files.js";
export { readNamedFiles } from "./named-files.js";
export type { KeptFile, KeptFiles } from "./kept-files.js";
export { openKeptFiles } from "./kept-files.js";
export type { HeldFile, HeldFiles } from "./held-files.js";
export { openHeldFiles } from "./held-files.js";
export type { Act, ActAbout, ActStore } from "./acts.js";
export { forgetRows, openActs } from "./acts.js";
export { skipSequences } from "./skip-sequences.js";
export { rowsWithin, type AskedRows } from "./shadow-rows.js";
export { rowAllows } from "./seen-rows.js";
export { openShownRows, type ShownRows } from "./shown-rows.js";
export { clearMesh, type ClearedMesh } from "./clear-mesh.js";
export { forgetAccepted } from "./answer-store.js";
export { lastWrite, openIssuedAccess, type IssuedAccess } from "./issued-access.js";
export { WriteTooLarge, type WriteLimit } from "./write-limit.js";
export { openMovedRows, type MovedRows } from "./moved-rows.js";
export type { Followers } from "./followers.js";
export { eachFollower, indexFollowers } from "./followers.js";
export { loadRows, loadTables } from "./server-log.js";
