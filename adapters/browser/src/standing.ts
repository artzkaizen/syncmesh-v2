import type { Result as ResultType } from "@syncmesh/result";

import { Result } from "@syncmesh/result";

import type { CarrierPort } from "./rendezvous.js";
import type { MeshTab } from "./tabs.js";

import { HostWorkerUnavailable } from "./errors.js";
import { scopedRendezvous } from "./scoped-rendezvous.js";
import { joinMesh, rendezvousAvailable } from "./tabs.js";

const NO_WORKER =
  "nothing says where the worker that holds this origin's copy comes from: add `syncmesh()` from \"syncmesh/vite\" to the bundler's plugins, or pass `worker` to `createClient`";

/** The part of a worker this file reads beyond its port: how it says it could not start. */
interface Failing {
  readonly addEventListener?: (type: "error", listener: (event: ErrorEvent) => void) => void;
}

/** A worker that would not start carries no sentence of its own: this is the one a status draws. */
const explained = (failure: Error): Error =>
  failure instanceof HostWorkerUnavailable
    ? new Error(
        `the worker that would hold this origin's copy could not be started${
          failure.cause instanceof Error ? ` (${failure.cause.message})` : ""
        }: a Content-Security-Policy without worker-src is the usual cause`,
      )
    : failure;

/** One standing in an origin's election per copy and page, however many clients reach for it. */
const standings = new Map<string, Promise<ResultType<MeshTab, Error>>>();
/** Who is told when this page's worker for a copy becomes its holder: the wire that reaches it now. */
const promotions = new Map<string, () => void>();

/**
 * This page's place among the tabs of one copy: its worker started and contending, and its
 * connection to the origin's rendezvous. A worker that fails before it answers is an error here,
 * which is what keeps a script that will not load from being a tab that waits for ever.
 */
export function standing(
  directory: string,
  start: (() => CarrierPort) | undefined,
  promoted: () => void,
): Promise<ResultType<MeshTab, Error>> {
  // a copy closed and opened again is reached by a new wire, which is the one to tell from here on
  promotions.set(directory, promoted);
  const held = standings.get(directory);
  if (held !== undefined) return held;
  if (start === undefined) return Promise.resolve(Result.err(new Error(NO_WORKER)));
  const failed = new Promise<ResultType<MeshTab, Error>>((settle) => {
    const watched = (): CarrierPort => {
      const worker: CarrierPort & Failing = start();
      worker.addEventListener?.("error", (event) =>
        settle(
          Result.err(
            new Error(
              `the worker that would hold this origin's copy could not start: ${event.message}`,
            ),
          ),
        ),
      );
      return worker;
    };
    const options = {
      worker: watched,
      scope: directory,
      onPromoted: () => promotions.get(directory)?.(),
    };
    // absent where the browser has no SharedWorker, which `joinMesh` then names as the reason
    if (rendezvousAvailable())
      Object.assign(options, { rendezvous: () => scopedRendezvous(directory) });
    void joinMesh(options).then((joined) => settle(joined.mapError(explained)));
  });
  standings.set(directory, failed);
  return failed;
}
