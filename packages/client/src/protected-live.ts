import type { Live, LiveListener, LiveSnapshot, LiveQuery, Runnable } from "@syncmesh/drizzle";

import { WorkspaceUnavailable } from "./workspace-error.js";

export interface Lifetime {
  readonly available: () => boolean;
  readonly check: () => void;
  readonly own: (dispose: () => void) => () => void;
  readonly report: (error: Error) => void;
}

const masked: LiveSnapshot<never> = {
  answered: false,
  data: [],
  status: "error",
  error: new WorkspaceUnavailable({ message: "Workspace closed" }),
};

/** Check factory rebuilds too. A probe must use the same session as the original select. */
export function workspaceQuery<T>(owned: WeakSet<object>, query: LiveQuery<T>) {
  const checked = (builder: Runnable<T>) => {
    if (!owned.has(builder))
      throw new WorkspaceUnavailable({ message: "Build the live query with this workspace's db" });
    return builder;
  };
  return query instanceof Function ? () => checked(query()) : checked(query);
}

/** A reference belongs to one generation, even when the underlying query has other readers. */
export function protectedLive<T>(life: Lifetime, view: Live<T>): Live<T> {
  const listeners = new Set<LiveListener<T>>();
  let released = false;
  const active = () => !released && life.available();
  const off = view.subscribe((rows, changes) => {
    for (const fn of listeners) if (active()) fn(rows, changes);
  });
  let drop: (() => void) | undefined;
  const release = () => {
    if (released) return;
    released = true;
    off();
    view.release();
    drop?.();
  };
  drop = life.own(() => {
    release();
    for (const listener of listeners) {
      try {
        listener([]);
      } catch (error) {
        life.report(
          error instanceof Error ? error : new WorkspaceUnavailable({ message: String(error) }),
        );
      }
    }
    listeners.clear();
  });
  const ready = view.ready.then(
    (rows) => (active() ? rows : []),
    (error) => {
      if (active()) throw error;
      return [];
    },
  );
  return {
    data: () => (active() ? view.data() : []),
    snapshot: () => (active() ? view.snapshot() : masked),
    // A caller can ask for ready long after the original promise resolved.
    get ready() {
      return ready.then((rows) => (active() ? rows : []));
    },
    subscribe(listener) {
      if (!active()) {
        listener([]);
        return () => undefined;
      }
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    release: () => {
      release();
      listeners.clear();
    },
  };
}
