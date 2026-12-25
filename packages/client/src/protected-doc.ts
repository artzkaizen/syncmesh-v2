import type { Documents, OpenDoc } from "@syncmesh/docs";
import type { DocAddress } from "@syncmesh/engine";

import type { Lifetime } from "./protected-live.js";

import { WorkspaceUnavailable } from "./workspace-error.js";

/** Adapter updates retained only for trusted local draft storage, never sent on lock. */
export interface PendingDoc {
  /** Table, row and document column for later reconciliation. */
  readonly address: DocAddress;
  /** Adapter-encoded updates that may include a burst already committing. */
  readonly updates: readonly Uint8Array[];
}

/** A document replica whose access and scheduled writes end with this session. */
export interface WorkspaceDoc<D> {
  /** Select a value synchronously without retaining the mutable document. */
  readonly read: <T>(select: (value: D) => T) => T;
  /** Apply a synchronous change to this session’s replica. */
  readonly edit: (change: (value: D) => void) => void;
  /** Observe changes until unsubscribe, close or lock. */
  readonly subscribe: OpenDoc<D>["subscribe"];
  /** Check authorization before publishing pending changes and return the write outcome. */
  readonly flush: OpenDoc<D>["flush"];
  /** While authorized, finish editing and request a final flush. */
  readonly close: () => void;
}

/** Keep mutable adapter values inside trusted, synchronous selectors and edits. */
export async function protectedDoc<D>(
  life: Lifetime,
  docs: Documents,
  address: DocAddress,
  allowed: (write: boolean) => boolean,
  preserve?: (draft: PendingDoc) => void,
): Promise<WorkspaceDoc<D>> {
  let closed = false;
  const check = (write = false) => {
    life.check();
    if (closed || !allowed(write))
      throw new WorkspaceUnavailable({ message: "Document access ended" });
  };
  check();
  const replica = (
    await docs.isolated<D>(address, () => life.available() && allowed(true))
  ).unwrap();
  const { handle } = replica;
  const subscriptions = new Set<() => void>();
  const disconnect = () => {
    closed = true;
    for (const stop of subscriptions) stop();
    subscriptions.clear();
  };
  const cancel = () => {
    disconnect();
    const pending = replica.detach();
    if (pending.isErr()) life.report(pending.error);
    else if (pending.value.length) preserve?.({ address, updates: pending.value });
  };
  const drop = life.own(cancel);
  if (!life.available() || !allowed(false)) {
    if (!closed) {
      drop();
      cancel();
    }
    check();
  }
  return {
    read(select) {
      check();
      const value = select(handle.value);
      check();
      return value;
    },
    edit(change) {
      check(true);
      change(handle.value);
    },
    async flush() {
      check(true);
      const result = await handle.flush();
      check();
      return result;
    },
    subscribe(listener) {
      check();
      const stop = handle.subscribe(() => {
        if (!closed && life.available() && allowed(false)) listener();
      });
      subscriptions.add(stop);
      return () => {
        subscriptions.delete(stop);
        stop();
      };
    },
    close() {
      if (closed) return;
      if (!life.available()) return;
      if (!allowed(true)) {
        drop();
        cancel();
        return;
      }
      disconnect();
      // A lock while close is awaiting its flush still detaches the replica.
      void handle
        .flush()
        .then((result) => {
          if (result.isErr()) life.report(result.error);
        }, life.report)
        .finally(() => {
          drop();
          cancel();
        })
        .catch(life.report);
    },
  };
}
