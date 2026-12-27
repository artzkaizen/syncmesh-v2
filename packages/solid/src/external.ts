import type { Accessor } from "solid-js";

import { createSignal, getOwner, onCleanup } from "solid-js";

/**
 * A value that lives outside Solid, as a signal: read once now, re-read on every notify, and
 * **kept by identity until `same` says it moved** — the Solid twin of the React package's
 * `useSyncExternalStore` plus a held snapshot. A notify that changed nothing a screen can see
 * costs no update downstream.
 *
 * Unsubscribes when the owner it was created under is disposed. Created with no owner (a module
 * scope, a test without `createRoot`) it stays subscribed for the life of the process, which is
 * what a module-scope reading means.
 */
export function fromExternal<T>(
  subscribe: (notify: () => void) => () => void,
  read: () => T,
  same: (a: T, b: T) => boolean = Object.is,
): Accessor<T> {
  const [value, setValue] = createSignal<T>(read(), { equals: same });
  // the function form: a reading that is itself a function would otherwise be called as an updater
  const off = subscribe(() => setValue(() => read()));
  if (getOwner() !== null) onCleanup(off);
  return value;
}
