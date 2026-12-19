import type { PeerGraph } from "@syncmesh/client";
import type { LinkEvent } from "@syncmesh/transport";
import type { Accessor } from "solid-js";

import { fromExternal } from "./external.js";

/** The slice of a client this reads: the graph, and the two feeds that move it. */
export interface PeersSource {
  readonly $peers: { readonly graph: () => PeerGraph };
  readonly $transports: {
    readonly onLinkEvent: (listener: (event: LinkEvent) => void) => () => void;
  };
  readonly $status: { readonly subscribe: (listener: () => void) => () => void };
}

const sameEdges = (a: PeerGraph, b: PeerGraph): boolean =>
  a.self === b.self &&
  a.edges.length === b.edges.length &&
  a.edges.every((edge, i) => {
    const other = b.edges[i];
    return (
      other !== undefined &&
      other.peer === edge.peer &&
      other.over.length === edge.over.length &&
      other.over.every((name, j) => name === edge.over[j])
    );
  }) &&
  a.silent.length === b.silent.length &&
  a.silent.every((name, i) => name === b.silent[i]);

/**
 * Who this device can reach right now, over what — its own edges and no further. `silent` names
 * the mediums that cannot enumerate their links (a relay socket), so an empty `edges` beside a
 * silent relay is not "alone".
 */
export function createPeers(client: PeersSource): Accessor<PeerGraph> {
  return fromExternal(
    (notify) => {
      const offLinks = client.$transports.onLinkEvent(notify);
      // a medium going down takes its edges with it and reports that as a status, not a link
      const offStatus = client.$status.subscribe(notify);
      return () => {
        offLinks();
        offStatus();
      };
    },
    () => client.$peers.graph(),
    sameEdges,
  );
}
