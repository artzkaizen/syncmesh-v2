import type { Live, LiveQuery, ReadOnlyDb } from "@syncmesh/drizzle";
import type { DocAddress, Principal, ValidatorSchema, WorkspaceAuthority } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { BlobHash, SqlDialect, TxReceipt } from "@syncmesh/storage";

import { readOnly, scopeReads } from "@syncmesh/drizzle";
import { can } from "@syncmesh/engine";
import { getRecord, readRow } from "@syncmesh/kernel";
import { TaggedError } from "@syncmesh/result";

import type { AccessVersion } from "./access-version.js";
import type { Auth } from "./auth.js";
import type { Blobs } from "./blobs.js";
import type { Handle } from "./handles.js";
import type { Mesh } from "./surface.js";

import { protectedDoc, type WorkspaceDoc, type PendingDoc } from "./protected-doc.js";
import { protectedLive, workspaceQuery, type Lifetime } from "./protected-live.js";
import { WorkspaceUnavailable } from "./workspace-error.js";
import { lifetime } from "./workspace-lifetime.js";

/** The first condition that ended this generation, delivered once after disposal. */
export type LockReason =
  | "manual"
  | "stopped"
  | "revoked"
  | "policy"
  | "forgotten"
  | "relay"
  | "narrowed"
  | "grant"
  | "expired"
  | "auth"
  | "membership"
  | "access"
  | "error";

/** A committed statement can outlive its session. Receipts contain IDs, never returned rows. */
export class WorkspaceWriteInterrupted extends TaggedError("WorkspaceWriteInterrupted")<{
  message: string;
  receipts: readonly TxReceipt[];
  cause: unknown;
}> {}

/** Binds one authenticated account to a verified device grant for one partition. */
export interface WorkspaceOptions {
  /** Route supported text equality views by changed keys. Other reads use ordinary refresh. */
  readonly selective?: boolean;
  /** Scope selected by the host and covered by the signed device grant. */
  readonly partition: PartitionKey;
  /** Account from the active authenticated session. */
  readonly account: string;
  /** A host dependency, e.g. membership or a worker's ownership of the session. */
  readonly access?: AccessVersion;
  /** A table name watches all partitions. Supply its exact partition to narrow that dependency. */
  readonly dependencies?: readonly (
    | string
    | { readonly table: string; readonly partition: PartitionKey }
  )[];
  /** Recheck a synchronous host restriction at every use of the verified principal. */
  readonly member?: (principal: Principal) => boolean;
  /** A hash has no intrinsic scope. Require a host check against authorized references. */
  readonly allowsBlob?: (hash: BlobHash) => boolean;
  /** Only the transports dedicated to this session. */
  readonly transports?: readonly string[];
  /** Receives unsent adapter updates synchronously during lock. Omit to discard them. */
  readonly onPendingDocument?: (draft: PendingDoc) => void;
  /** Clear host caches synchronously after owned handles have been masked and released. */
  readonly onLock?: (reason: LockReason) => void;
  /** Report failed checks or disposal callbacks without interrupting cleanup. */
  readonly onError?: (error: Error) => void;
}

type Db<D extends SqlDialect> = Handle<D>["db"];
/** All reads and writes belong to one generation. A locked handle cannot be reused. */
export interface Workspace<D extends SqlDialect> {
  /** Recheck the current permission and mask the generation on any denial. */
  readonly available: () => boolean;
  /** Release owned resources once. A transport may supply the relay denial reason. */
  readonly lock: (reason?: "manual" | "relay") => void;
  /** Read-only scoped Drizzle handle for direct reads and live query factories. */
  readonly db: ReadOnlyDb<Db<D>>;
  /** Guard an already authorized host operation, including its eventual answer. */
  readonly run: <T>(work: () => PromiseLike<T>) => Promise<T>;
  /** Returns committed event and operation IDs. A late failure carries any committed receipts. */
  readonly write: <T>(
    work: (db: Pick<Db<D>, "insert" | "update" | "delete">) => PromiseLike<T>,
  ) => Promise<readonly TxReceipt[]>;
  /** Build the query from this session’s read-only db. Release it when the view leaves. */
  readonly live: <T>(query: LiveQuery<T>) => Live<T>;
  /** Open an isolated replica, checking the parent row before reads and edits. */
  readonly document: <T>(address: DocAddress) => Promise<WorkspaceDoc<T>>;
  /** Require an authorized reference both before and after the blob read. */
  readonly fetch: (hash: BlobHash) => ReturnType<Blobs["fetch"]>;
  /** Publish bytes under the workspace partition while authorized. */
  readonly put: (bytes: Uint8Array) => ReturnType<Blobs["put"]>;
}

export interface WorkspaceDeps<D extends SqlDialect> extends WorkspaceAuthority {
  readonly schema: ValidatorSchema;
  readonly auth: Auth | undefined;
  readonly open: (actor: Principal, check: () => void) => Handle<D>;
  readonly mesh: Pick<Mesh<D>, "docs" | "blobs" | "transports">;
  readonly closed: AbortSignal;
}

function resources<D extends SqlDialect>(
  deps: WorkspaceDeps<D>,
  options: WorkspaceOptions,
  life: Lifetime,
  actor: Principal,
) {
  const { engine, schema, mesh } = deps;
  const { partition } = options;
  const allowed = (address: DocAddress, write: boolean) => {
    const { table, key } = address;
    const state = engine.state();
    const row = readRow(state, table, key);
    if (!row || getRecord(state, table, key)?.partition !== partition) return false;
    const source = { partition, rows: (t: typeof table, k: typeof key) => readRow(state, t, k) };
    return (
      can(schema, actor, `${table}.read`, row, undefined, source) &&
      (!write || can(schema, actor, `${table}.update`, row, undefined, source))
    );
  };
  const run = async <T>(work: () => PromiseLike<T>) => {
    life.check();
    const result = await work();
    life.check();
    return result;
  };
  return {
    run,
    document: async <T>(address: DocAddress) => {
      if (!mesh.docs) throw new WorkspaceUnavailable({ message: "Documents unavailable" });
      return protectedDoc<T>(
        life,
        mesh.docs,
        address,
        (write) => allowed(address, write),
        options.onPendingDocument,
      );
    },
    fetch: async (hash: BlobHash) => {
      const check = () => {
        life.check();
        if (!options.allowsBlob?.(hash))
          throw new WorkspaceUnavailable({ message: "Blob outside workspace" });
      };
      check();
      const result = await mesh.blobs.fetch(hash);
      check();
      return result;
    },
    put: (bytes: Uint8Array) => run(() => mesh.blobs.put(bytes, { partition })),
  };
}

export function openWorkspace<D extends SqlDialect>(
  deps: WorkspaceDeps<D>,
  options: WorkspaceOptions,
): Workspace<D> {
  const life = lifetime(deps, options);
  try {
    const handle = deps.open(life.grant, life.check);
    const owned = new WeakSet<object>();
    const db = readOnly(scopeReads(handle.db, handle.read, owned));
    const guarded = resources(deps, options, life, life.grant);
    life.activate();
    return {
      ...guarded,
      db,
      available: life.available,
      lock: life.lock,
      write: async (work) => {
        life.check();
        // Keep concurrent callers' receipts separate, including a commit racing a lock.
        const writer = deps.open(life.grant, life.check);
        const receipts: TxReceipt[] = [];
        const off = writer.onCommit((receipt) => receipts.push(receipt));
        try {
          await work({
            insert: writer.db.insert.bind(writer.db),
            update: writer.db.update.bind(writer.db),
            delete: writer.db.delete.bind(writer.db),
          });
          life.check();
          return receipts;
        } catch (cause) {
          if (!receipts.length) throw cause;
          throw new WorkspaceWriteInterrupted({
            message: "Workspace write interrupted after commit",
            receipts,
            cause,
          });
        } finally {
          off();
        }
      },
      live(query) {
        life.check();
        return protectedLive(life, handle.live(workspaceQuery(owned, query)));
      },
    };
  } catch (error) {
    life.lock();
    throw error;
  }
}
