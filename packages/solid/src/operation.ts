import type { Accessor } from "solid-js";

import { createComputed, createMemo, createSignal, onCleanup } from "solid-js";

/** One durable operation record; `@syncmesh/client`'s `OperationRecord` satisfies this structurally. */
export interface OperationRecord {
  readonly id: string;
  readonly label: string;
  readonly status: "applied" | "blocked" | "superseded";
  readonly correction?: { readonly by: string; readonly reason: string };
}

/** A handle on one operation: `client.$operations.get(id)`. `status()` keeps its identity until it reads differently. */
export interface OperationRef<O extends OperationRecord> {
  readonly id: string;
  readonly status: () => O | undefined;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * One write's durable record — after a restart too, because the interesting states of a write
 * outlive any call site. The ref may name a write that has not committed yet; the record appears
 * when it does. Keyed on the ref's id, never the ref object, so an accessor that rebuilds the ref
 * does not re-subscribe.
 *
 * ```tsx
 * const op = createOperation(() => (id() ? mesh.api.$operations.get(id()!) : undefined));
 * <Show when={op()?.correction}>{(c) => <Overruled reason={c().reason} />}</Show>
 * ```
 */
export function createOperation<O extends OperationRecord>(
  ref: Accessor<OperationRef<O> | undefined>,
): Accessor<O | undefined> {
  const held = createMemo(ref, undefined, { equals: (a, b) => a?.id === b?.id });
  const [record, setRecord] = createSignal<O | undefined>(undefined);

  createComputed(() => {
    const current = held();
    setRecord(() => current?.status());
    if (current === undefined) return;
    const off = current.subscribe(() => setRecord(() => current.status()));
    onCleanup(off);
  });

  return record;
}
