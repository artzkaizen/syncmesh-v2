import type { Engine, FoldBatch } from "@syncmesh/engine";
import type { SqlDialect } from "@syncmesh/storage";

import { workspaceAccess } from "@syncmesh/engine";
import { getRecord } from "@syncmesh/kernel";
import { MAX_TIMER_MS, Temporal } from "@syncmesh/temporal";
import { equalClaims, partitionPrincipal } from "@syncmesh/wire";

import type { WorkspaceDeps, WorkspaceOptions, LockReason } from "./workspace.js";

import { WorkspaceUnavailable } from "./workspace-error.js";

function affects(
  engine: Engine,
  batch: FoldBatch,
  dependencies: NonNullable<WorkspaceOptions["dependencies"]>,
) {
  for (const table of batch.writeTables) {
    for (const dependency of dependencies) {
      if (dependency === table) return true;
      if (!(dependency instanceof Object) || dependency.table !== table) continue;
      const keys = batch.writeKeys.get(table);
      if (!keys?.size) return true;
      for (const key of keys) {
        const scope = getRecord(engine.state(), table, key)?.partition;
        if (!scope || scope === dependency.partition) return true;
      }
    }
  }
  return false;
}

export function lifetime<D extends SqlDialect>(deps: WorkspaceDeps<D>, options: WorkspaceOptions) {
  const { engine, auth, closed, now = () => Temporal.Now.instant() } = deps;
  const { partition, account, access, member } = options;
  const lease = workspaceAccess(deps, partition, engine.peerId);
  if (!lease) throw new WorkspaceUnavailable({ message: "No workspace grant" });
  const version = access?.current();
  const initial = auth?.principal(partition);
  let until = auth?.status().expiresAt?.epochMilliseconds ?? Infinity;
  const owned = new Set<() => void>();
  let active = false;
  let locked = false;
  const report = (error: Error) => {
    try {
      options.onError?.(error);
    } catch {
      /* a failed reporter cannot stop disposal */
    }
  };
  const dispose = (stop: () => void) => {
    try {
      stop();
    } catch (error) {
      report(error instanceof Error ? error : new WorkspaceUnavailable({ message: String(error) }));
    }
  };
  const own = (stop: () => void) => {
    if (locked) dispose(stop);
    else owned.add(stop);
    return () => void owned.delete(stop);
  };
  const lock = (reason: LockReason = "manual") => {
    if (locked) return;
    locked = true;
    for (const stop of owned) dispose(stop);
    owned.clear();
    if (!active) return;
    for (const name of options.transports ?? [])
      dispose(() => {
        void deps.mesh.transports.remove(name).catch(report);
      });
    if (options.onLock) dispose(() => options.onLock?.(reason));
  };
  const reason = (): LockReason | undefined => {
    if (lease.grant.account !== account) return "grant";
    const failure = lease.failure();
    if (failure) return failure;
    if (auth && (auth.principal()?.account !== account || now().epochMilliseconds >= until))
      return "auth";
    if (access && (version === undefined || version !== access.current())) return "access";
    if (member && !member(partitionPrincipal(lease.grant, partition))) return "membership";
    return undefined;
  };
  const available = () => {
    if (!locked) {
      try {
        const why = reason();
        if (why) lock(why);
      } catch (error) {
        lock("error");
        report(
          error instanceof Error ? error : new WorkspaceUnavailable({ message: String(error) }),
        );
      }
    }
    return !locked;
  };
  const check = () => {
    if (!available()) throw new WorkspaceUnavailable({ message: "Workspace access ended" });
  };
  const stopped = () => lock("stopped");
  if (closed.aborted) stopped();
  check();
  closed.addEventListener("abort", stopped);
  own(() => closed.removeEventListener("abort", stopped));
  own(lease.subscribe(() => lock(lease.failure() ?? "grant")));
  if (access) own(access.subscribe(() => lock("access")));
  if (auth) {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      if (available() && until !== Infinity)
        timer = setTimeout(schedule, Math.min(MAX_TIMER_MS, until - now().epochMilliseconds));
    };
    own(
      auth.subscribe(() => {
        const next = auth.principal(partition);
        if (
          !initial ||
          !next ||
          !available() ||
          initial.role !== next.role ||
          !equalClaims(initial.claims, next.claims)
        )
          return lock("auth");
        until = auth.status().expiresAt?.epochMilliseconds ?? Infinity;
        schedule();
      }),
    );
    schedule();
    own(() => clearTimeout(timer));
  }
  if (options.dependencies) {
    const tables = options.dependencies;
    own(
      engine.onFoldBatch((batch) => {
        if (affects(engine, batch, tables)) lock("membership");
      }),
    );
  }
  return {
    available,
    lock,
    check,
    report,
    own,
    grant: lease.grant,
    /** Who this device is in the workspace, with the role it holds there. */
    actor: partitionPrincipal(lease.grant, partition),
    activate() {
      check();
      active = true;
    },
  };
}
