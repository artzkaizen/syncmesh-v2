import type { Router } from "@syncmesh/procedures";
import type { ActiveMode, Client, ClientOptions } from "@syncmesh/procedures/device";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { openClient } from "@syncmesh/procedures/device";

const ELSEWHERE =
  "createClient was called on a phone from `syncmesh`, which knows of no place to keep this device's copy there. Import it from `syncmesh/expo`; until then every read and write answers with this sentence";

/** A phone's stand-in for the browser's `createClient`: handed its own `storage` it works, and without says where to go. */
export function createClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(options: ClientOptions<R, C, PC> & { readonly active?: M }): Client<R, PC, M> {
  if (options.storage !== undefined) return openClient<R, C, PC, M>(options);
  return openClient<R, C, PC, M>(options, { refusal: new Error(ELSEWHERE) });
}
