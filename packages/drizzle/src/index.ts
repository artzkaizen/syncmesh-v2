import type { Engine, Principal, Validator } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { WriteLimit, OperationStore, SqlDialect, SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import { syncedTables } from "@syncmesh/schema";
import { createWriter } from "@syncmesh/storage";
import { PgDialect } from "drizzle-orm/pg-core";

import type { FaceDeps } from "./face.js";
import type { ReadSchema } from "./read.js";

import { postgresFace } from "./postgres.js";
import { sqliteFace } from "./sqlite.js";

export type { Live, LiveListener, LiveQuery, LiveSnapshot, LiveSource, Runnable } from "./live.js";
export { createLive } from "./live.js";
export type { LiveChange, Patched } from "./patch.js";
export { patchWindow } from "./patch.js";
export type { LiveWindow } from "./window.js";
export { driverValues, keyOfRows, limitOfRows, windowPlan } from "./window.js";
export { compareCells } from "./order.js";
export { queryIdentity, readFrom, tableIdentity, queryTables } from "./tree.js";
export { moveStatement, type AskedMove } from "./move-statement.js";
export type { ProxyMethod, ProxyResult, ProxySink, WriteNaming } from "./proxy.js";
export type { ReadSchema, ReadScope } from "./read.js";
export { readColumns, readPredicate, readScope } from "./read.js";
export type { PlacedDeps } from "./placed.js";
export { placement } from "./placed.js";
export type { FilledColumn, HandlerDb, PostgresHandlerDb, SqliteHandlerDb } from "./handler-db.js";
export type { ReadOnlyDb } from "./scoped.js";
export type { DriverClient } from "./scoped.js";
export { readOnly, revocable, scopeReads } from "./scoped.js";
export type { SyncState } from "./sync-of.js";
export type { RowAnswer } from "./row-status.js";
export { rowStatus } from "./row-status.js";
export { ROW_SYNC_TABLE, columns, rowOperationId, rowSyncState } from "./sync-of.js";
export { replaceEqualDeep } from "./equal.js";
export type { CommitHub, Span } from "./face.js";
export type { SqliteMeshDb } from "./sqlite.js";
export type { PostgresMeshDb } from "./postgres.js";

/**
 * Drizzle over a mesh (D20). The app reads and writes its tables with Drizzle; underneath, every
 * write statement is captured into one signed event, every read source carries the caller's
 * `read` rule, and a live query re-runs when a fold touches its tables. Drizzle executes through
 * its proxy driver over the mesh's own connection — SQLite on a device, Postgres on an
 * authority — so the app's statements run inside the capturing transaction, and there is one
 * ordering of transactions on it.
 *
 * The rule this rests on: a table is defined once in your Drizzle schema, synced through the
 * mesh, and materialised into that same table. Never write a synced table with raw SQL on the
 * server — a write that does not pass through a handle is invisible to capture, becomes no
 * event, and diverges from every peer.
 */

export interface MeshDrizzleOptions<D extends SqlDialect = "sqlite"> {
  readonly engine: Engine;
  readonly validate: Validator;
  readonly selective?: boolean | undefined;
  readonly check?: (() => void) | undefined;
  /** The connection the tables live on, with capture installed (`openStores` does both). Its dialect picks the face. */
  readonly driver: SqlDriver & { readonly dialect?: D };
  /** The manifest: which tables sync, their rules, the role ladders. */
  readonly schema: ReadSchema;
  /** The instance every write runs under and every read is confined to. */
  readonly partition?: PartitionKey;
  /**
   * Act as this principal: `read()` sources admit only rows their `read` rule admits, and a
   * write their rules deny is refused before COMMIT. The events stay the device's.
   */
  readonly as?: Principal;
  /** `as` is this node's own session, not somebody it acts for: see `WriterDeps.asItself`. */
  readonly asItself?: boolean;
  /** `as` is the server's own session, whose writes name nobody: see `WriterDeps.server`. */
  readonly server?: boolean;
  /**
   * Writes each synced commit's durable operation record inside the transaction (book ch. 10).
   * Build it on `Stores.driver`, the same driver as `driver`: on a device its rows are the log's,
   * and only that driver journals them with the write (RFC-0022).
   */
  readonly operations?: OperationStore;
  readonly now?: () => Temporal.Instant;
  /** The most one write may carry. */
  readonly limit?: WriteLimit | undefined;
  /** Told when anything is heard of a write of this device: what re-runs a query of `rowStatus`. */
  readonly onWritesHeard?: (listener: () => void) => () => void;
}

/** The handle a dialect hands out: `db`, `read` and `live` over that dialect's Drizzle. */
export type MeshHandle<D extends SqlDialect = "sqlite"> = D extends "postgres"
  ? ReturnType<typeof postgresFace>
  : ReturnType<typeof sqliteFace>;

/** `MeshHandle["db"]` under its SQLite-era name. */
export type MeshDb = MeshHandle["db"];

export function meshDrizzle<D extends SqlDialect = "sqlite">(
  options: MeshDrizzleOptions<D>,
): MeshHandle<D> {
  const { engine, validate, driver, schema, partition, as: actor } = options;
  const tables = syncedTables(schema);
  const writerDeps = {
    check: options.check,
    engine,
    validate,
    driver,
    tables,
    schema,
    limit: options.limit,
  };
  if (actor !== undefined)
    Object.assign(writerDeps, {
      actor,
      asItself: options.asItself === true,
      server: options.server === true,
    });
  if (options.operations !== undefined)
    Object.assign(writerDeps, { operations: options.operations });
  if (options.now !== undefined) Object.assign(writerDeps, { now: options.now });
  const deps: FaceDeps = {
    selective: options.selective,
    check: options.check,
    onWritesHeard: options.onWritesHeard,
    engine,
    schema,
    driver,
    writer: createWriter(writerDeps),
    pgDialect: () => new PgDialect(),
  };
  if (partition !== undefined) Object.assign(deps, { partition });
  if (actor !== undefined) Object.assign(deps, { actor });
  // SAFETY: the driver's dialect is D; each face is the D-typed handle
  return (driver.dialect === "postgres" ? postgresFace(deps) : sqliteFace(deps)) as MeshHandle<D>;
}
export { sqliteReplica } from "./replica.js";
export { syncedColumns } from "./pg-columns.js";
