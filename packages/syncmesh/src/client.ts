import type { TabClientOptions } from "@syncmesh/browser";
import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, Client } from "@syncmesh/procedures/device";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createTabClient, hostClient, workerSeat } from "@syncmesh/browser";
import { openClient } from "@syncmesh/procedures/device";

/** The one member of a page's global scope this reads, to tell a browser tab from everything else. */
interface PageScope {
  readonly document?: object;
}

/**
 * This device's client: its own copy of the data, and the app's procedures over it. Returns at
 * once; reads and writes made before the copy is open wait for it.
 *
 * Where the copy is kept follows from where this runs, unless `storage` says. In a browser tab it
 * is SQLite in the origin's private files, held by one worker that every tab of the origin
 * shares and that this call starts. Anywhere else it is the `storage` it is handed.
 *
 * @example
 * export const client = createClient({ schema, procedures, url: "/sync" });
 * export const { api } = client;
 */
export function createClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(options: TabClientOptions<R, C, PC, M>): Client<R, PC, M> {
  if (options.storage === undefined) {
    // the same module, loaded by the worker that holds the copy: there this call is the device
    const seat = workerSeat();
    if (seat !== undefined) return hostClient(seat, options);
    // SAFETY: read as one optional member, which a page has and a server or a worker does not
    if ((globalThis as PageScope).document !== undefined) return createTabClient(options);
  }
  const { worker: _worker, ...device } = options;
  return openClient<R, C, PC, M>(device);
}
