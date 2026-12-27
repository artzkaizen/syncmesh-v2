/* oxlint-disable anti-slop/no-unknown-parameters -- this file *is* the thread boundary: a `postMessage` hands over `unknown` and the `kind` is the parse (as in host-worker.ts) */

import type { WirePort } from "@syncmesh/sqlite-wasm";

import type { Control } from "./election.js";
import type { HostScope } from "./host-worker.js";
import type { MemberPush } from "./member-protocol.js";
import type { LoadInspector } from "./worker-seat.js";

import { MESH_LOCK } from "./election.js";
import { hostOn } from "./host-worker.js";
import { takeWorkerSeat } from "./worker-seat.js";

export { provideWorker } from "./worker-seat.js";

/** How often a tab is told this worker is still loading, so it does not take the wait for a dead host. */
const PULSE_MS = 2_000;

const NO_CLIENT =
  "the module this worker loaded made no client for this copy: the worker must load the module whose `createClient` the page calls";

/** What the worker is started with beside the app's module. */
export interface ServeClientOptions {
  /**
   * Serves this origin's inspector to its tabs, loaded when one is first opened. Absent, no page
   * of this origin can read the device through it.
   */
  readonly inspector?: LoadInspector | undefined;
}

const say = (port: WirePort, member: "opening" | "blocked", payload: string | null): void =>
  port.postMessage({ kind: "member", member, key: "", payload } satisfies MemberPush);

/**
 * The whole of the worker that holds an origin's copy, where no bundler plugin writes it.
 *
 * Every tab starts this worker and one of them is elected. Only that one calls `load`, which
 * imports the module that calls `createClient`: in this worker that call opens the device's
 * SQLite in the origin's private files and serves it to every tab. A worker that is not elected
 * loads nothing.
 *
 * @example
 * // src/web/sync-worker.ts
 * import { serveClient } from "syncmesh/worker";
 * serveClient(() => import("./sync"));
 */
export function serveClient(load: () => Promise<object>, options: ServeClientOptions = {}): void {
  const seat = takeWorkerSeat(options.inspector);
  let directory: string | undefined;
  /** Why the app's module made no client here, once it is loaded; `undefined` when it did. */
  let loading: Promise<string | undefined> | undefined;

  const serve = (port: WirePort): void => {
    loading ??= load().then(
      () => undefined,
      (cause: unknown) =>
        `the module that makes this origin's client could not be loaded in its worker: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
    );
    say(port, "opening", null);
    const pulse = setInterval(() => say(port, "opening", null), PULSE_MS);
    void loading.then((refusal) => {
      clearInterval(pulse);
      const accept = directory === undefined ? undefined : seat.hosting(directory);
      if (refusal === undefined && accept !== undefined) accept(port);
      else say(port, "blocked", refusal ?? NO_CLIENT);
    });
  };

  // SAFETY: this module is only ever reached from a dedicated worker's entry, where `globalThis`
  // is a `DedicatedWorkerGlobalScope`, as in `hostWorker`
  /* oxlint-disable-next-line anti-slop/no-chained-type-assertions -- as in `hostWorker`: `lib.dom.d.ts` does not declare this scope, and `HostScope` is the whole of what is claimed */
  const scope = globalThis as unknown as HostScope;
  const inner: HostScope = {
    postMessage: (message) => scope.postMessage(message),
    onmessage: null,
  };
  if (scope.navigator !== undefined) Object.assign(inner, { navigator: scope.navigator });
  hostOn(inner, serve);
  scope.onmessage = (event) => {
    // SAFETY: the only sender is this worker's own page, whose every post is a `Control`
    const control = event.data as Control;
    // the lock a tab contends for names the copy it wants held
    if (control.kind === "contend") {
      directory = control.lock.slice(MESH_LOCK.length);
      // one worker per copy: the client the app's module makes here is told whose copy it holds
      seat.ask(directory);
    }
    inner.onmessage?.(event);
  };
}
