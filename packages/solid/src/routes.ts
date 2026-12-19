import type { Route } from "@syncmesh/transport";
import type { Accessor } from "solid-js";

import { fromExternal } from "./external.js";

export interface RoutesSource {
  readonly $routes: {
    readonly all: () => readonly Route[];
    readonly onChange: (listener: () => void) => () => void;
  };
}

const same = (a: readonly Route[], b: readonly Route[]): boolean =>
  a.length === b.length &&
  a.every((route, i) => {
    const other = b[i];
    return (
      other !== undefined &&
      other.to === route.to &&
      other.via === route.via &&
      other.hops === route.hops &&
      other.expiresAt.equals(route.expiresAt)
    );
  });

/**
 * Every destination this device knows a way to, and how far: `to`, the next hop `via`, and
 * `hops`. An empty list is a dead zone, the honest answer rather than a hang.
 */
export function createRoutes(client: RoutesSource): Accessor<readonly Route[]> {
  return fromExternal(
    (notify) => client.$routes.onChange(notify),
    () => client.$routes.all(),
    same,
  );
}
