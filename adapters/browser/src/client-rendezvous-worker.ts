import type { ConnectScope } from "./broker.js";

import { scopedBroker } from "./scoped-broker.js";

/**
 * The `SharedWorker` every tab of an origin that uses `createClient` connects to: where a tab
 * that does not hold a copy finds the one that does. It holds no database and can hold none.
 */

// SAFETY: this module is only ever a shared worker's entry, where `globalThis` is a
// `SharedWorkerGlobalScope`, whose one member this file uses is `onconnect`
/* oxlint-disable-next-line anti-slop/no-chained-type-assertions -- as in rendezvous-worker.ts: the DOM library does not declare this scope, and `onconnect` is the whole of what is claimed */
scopedBroker(globalThis as unknown as ConnectScope);
