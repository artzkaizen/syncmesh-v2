import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { SqlDialect, SqlValue, SqlDriver } from "@syncmesh/storage";
import type { LocalProtection } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";

import type { Booted } from "./boot.js";
import type { MeshOptions } from "./options.js";
import type { Mesh } from "./surface.js";

import { createDrafts } from "./drafts.js";
import { openHandles, type HandleExtras } from "./handles.js";
import { meterHandles, type HandleTally } from "./inspect.js";
import { WorkspaceUnavailable } from "./workspace-error.js";
import { openWorkspace, type WorkspaceOptions } from "./workspace.js";

export function openProtectedWorkspace<
  C extends ColumnsMap,
  D extends SqlDialect,
  PC extends PresenceMap,
>(
  mesh: Mesh<D, PC>,
  options: MeshOptions<C, D, PC>,
  booted: Booted,
  extras: HandleExtras,
  tally: HandleTally,
  closed: AbortSignal,
  request: WorkspaceOptions,
) {
  return Result.try({
    try: () => {
      const { trust, schema } = options;
      // a workspace reads its rows from memory, from code that cannot wait for a read
      if (mesh.engine["~rows"] !== undefined)
        throw new WorkspaceUnavailable({
          message:
            "A server whose database is its only store opens no workspace: it holds no row in memory between batches. Read and write through its procedures",
        });
      if (!trust?.authority || !trust.issuer)
        throw new WorkspaceUnavailable({
          message: "Protected workspaces need an authority and issuer",
        });
      return openWorkspace<D>(
        {
          engine: mesh.engine,
          grants: mesh.grants,
          schema,
          mesh,
          closed,
          auth: options.auth ? mesh.auth : undefined,
          authority: trust.authority,
          issuer: trust.issuer,
          ...(options.now && { now: options.now }),
          open: (actor, check) =>
            meterHandles(tally, openHandles<C, D, PC>(schema, booted, { ...extras, check }))(
              request.partition,
              {
                // the workspace opened on this device's verified access to the partition
                as: { ...actor, partitions: [request.partition] },
                selective: request.selective,
              },
            ).unwrap(),
        },
        request,
      );
    },
    catch: (cause) =>
      cause instanceof WorkspaceUnavailable
        ? cause
        : new WorkspaceUnavailable({ message: "Workspace initialization failed", cause }),
  });
}

/** Raw SQL stays on the privileged mesh. A bare event store has neither drafts nor SQL. */
export function attachLocal<D extends SqlDialect, PC extends PresenceMap>(
  surface: Mesh<D, PC>,
  driver: SqlDriver | undefined,
  protection: LocalProtection | undefined,
) {
  if (!driver) return;
  Object.assign(surface, {
    drafts: createDrafts(driver, { protection }),
    query: (sql: string, params?: readonly SqlValue[]) => driver.all(sql, params),
  });
}
