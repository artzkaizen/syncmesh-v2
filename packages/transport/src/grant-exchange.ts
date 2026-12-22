import type { PeerId } from "@syncmesh/kernel";
import type { GrantRegistry } from "@syncmesh/wire";

import type { ReadGate } from "./read-gate.js";

/** What handing one link's far side the access records it may read needs. */
export interface GrantExchangeDeps {
  readonly grants: GrantRegistry;
  /** Absent, the far side is handed every record whole, as every mesh with no issuer hands them. */
  readonly gate: ReadGate | undefined;
  /** The peer the handshake proved; `undefined` on a link that runs none, which is carried whole. */
  readonly reader: () => PeerId | undefined;
  readonly send: (wire: Uint8Array) => void;
}

/**
 * The access records one link carries: every one held when it opens, and each as it is learned,
 * cut to what the far side is in, so none names a partition it is not. When the far side's own
 * access is learned or changes, what it may now read is sent again.
 *
 * @returns `open` sends what is held; `close` stops following what is learned.
 */
export function createGrantExchange(deps: GrantExchangeDeps) {
  const { grants, gate, reader, send } = deps;
  const offer = (wire: Uint8Array): void => {
    const cut = gate === undefined ? wire : gate.discloses(reader(), wire);
    if (cut !== undefined) send(cut);
  };
  const open = (): void => {
    for (const wire of grants.allWires()) offer(wire);
  };
  const off = grants.onRegistered((grant, wire) => {
    if (gate !== undefined && grant.device === reader()) open();
    else offer(wire);
  });
  return { open, close: off };
}
