import type { CarrierPort } from "./rendezvous.js";
import type { CopyNaming } from "./scoped-broker.js";

/**
 * This tab's connection to the rendezvous of one copy of its origin.
 *
 * The `SharedWorker` is the library's own and is named here in the form bundlers follow, so
 * nothing in an app says where it is.
 */
export function scopedRendezvous(directory: string): CarrierPort {
  const shared = new SharedWorker(new URL("./client-rendezvous-worker.js", import.meta.url), {
    type: "module",
    name: "syncmesh",
  });
  const channel = new MessageChannel();
  shared.port.postMessage({ directory } satisfies CopyNaming, [channel.port1]);
  return channel.port2;
}
