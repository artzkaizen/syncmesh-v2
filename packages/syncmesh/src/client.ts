import type { TabClientOptions } from "@syncmesh/browser";
import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, Client } from "@syncmesh/procedures/device";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createTabClient, hostClient, workerSeat } from "@syncmesh/browser";
import { openClient } from "@syncmesh/procedures/device";

/**
 * What a client made outside a browser tab says of itself. A module that makes its client where
 * it is imported is loaded on a server too, and there it has to do nothing rather than fail.
 */
const NOWHERE =
  "createClient was called outside a browser tab. Only in a browser does it have somewhere to keep this device's copy and the key it signs with, so here it opens nothing and asks no server anything: every read and write answers with this sentence";

/** The members of a global scope this reads, to tell a browser from everything else. */
interface PageScope {
  readonly document?: object;
  /** Where a browser keeps the key a device signs with; a server has none. */
  readonly indexedDB?: object;
}

/**
 * This device's client: its own copy of the data, and the app's procedures over it. Returns at
 * once; reads and writes made before the copy is open wait for it.
 *
 * Where the copy is kept follows from where this runs, unless `storage` says. In a browser tab it
 * is SQLite in the origin's private files, held by one worker that every tab of the origin
 * shares and that this call starts; a page that hands it `storage` keeps the copy on its own
 * thread instead. Outside a browser tab it opens nothing: its status reads `blocked` with why,
 * and every call answers with the same.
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
  // SAFETY: read as one optional member, which a browser's page and its workers have and a server does not
  const browser = (globalThis as PageScope).indexedDB !== undefined;
  // a browser thread handed its own storage holds the copy itself, as it always could
  if (browser) return openClient<R, C, PC, M>(device);
  return openClient<R, C, PC, M>(device, { refusal: new Error(NOWHERE) });
}
