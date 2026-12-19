import type { WirePort } from "@syncmesh/browser";

import { hostWorker } from "@syncmesh/browser/host-worker";

/**
 * The worker that holds this origin's copy of the data: one database and one mesh for every
 * tab. A tab talks to it over a port. Everything it opens is in `host.ts`.
 */
let host: Promise<(port: WirePort) => void> | undefined;

hostWorker((port) => {
  host ??= import("./host.js").then((module) => module.openHost());
  void host.then((accept) => accept(port));
});
