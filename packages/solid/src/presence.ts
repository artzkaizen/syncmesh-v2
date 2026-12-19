import type { Accessor } from "solid-js";

import { createComputed, createMemo, createSignal, onCleanup } from "solid-js";

/** The slice of a presence topic this reads — `mesh.presence("board:b1").cursor`. */
export interface PresenceTopic<P> {
  readonly peers: () => readonly P[];
  readonly subscribe: (listener: () => void) => () => void;
}

const samePeers = <P>(a: readonly P[], b: readonly P[]): boolean =>
  a.length === b.length && a.every((peer, i) => peer === b[i]);

/**
 * Everyone at a presence topic: moves when anyone's value changes or expires, and not otherwise.
 * `peers()` builds a fresh array per call, so the last one is held until its contents differ.
 * The topic is an accessor: a different topic re-subscribes.
 *
 * ```tsx
 * const cursors = createPresence(() => mesh.presence(`page:${id()}`).cursor);
 * <For each={cursors()}>{(c) => <Cursor at={c.value} />}</For>
 * ```
 */
export function createPresence<P>(topic: Accessor<PresenceTopic<P>>): Accessor<readonly P[]> {
  const [peers, setPeers] = createSignal<readonly P[]>([], { equals: samePeers });
  const current = createMemo(topic);
  createComputed(() => {
    const held = current();
    setPeers(() => held.peers());
    const off = held.subscribe(() => setPeers(() => held.peers()));
    onCleanup(off);
  });
  return peers;
}
