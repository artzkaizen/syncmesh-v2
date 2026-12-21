/* oxlint-disable anti-slop/no-unknown-parameters -- this file *is* the thread boundary: a `postMessage` hands over `unknown` and the first message is the parse (as in broker.ts) */

import type { ConnectScope } from "./broker.js";

import { broker } from "./broker.js";

/** What a tab says first on its connection to the origin's rendezvous: which copy it is about. */
export interface CopyNaming {
  readonly directory: string;
}

/**
 * One rendezvous for an origin with more than one copy: a {@link broker} per copy, behind the one
 * `SharedWorker` an origin has. A tab names its copy with its first message and hands over a
 * port; from then on that port is its connection to that copy's broker and nothing else.
 */
export function scopedBroker(scope: ConnectScope): void {
  const brokers = new Map<string, ConnectScope>();
  scope.onconnect = (event) => {
    const port = event.ports[0];
    if (port === undefined) return;
    port.onmessage = (first) => {
      // SAFETY: the only sender is `scopedRendezvous`, whose one post on this port is a `CopyNaming`
      const { directory } = first.data as CopyNaming;
      let inner = brokers.get(directory);
      if (inner === undefined) {
        inner = { onconnect: null };
        broker(inner);
        brokers.set(directory, inner);
      }
      inner.onconnect?.(first);
    };
  };
}
