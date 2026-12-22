import type { PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { GrantRegistry } from "@syncmesh/wire";

import { heldGrantWire, readGrantOrigin } from "@syncmesh/wire";

import type { FrameClass } from "./frame-parts.js";
import type { ReadGate } from "./read-gate.js";

import { KIND } from "./frame-parts.js";
import { grantFrame } from "./frame.js";

/** What handing one link's far side the access records it may read needs. */
export interface GrantExchangeDeps {
  readonly grants: GrantRegistry;
  /** Absent, the far side is handed every record whole, as every mesh with no issuer hands them. */
  readonly gate: ReadGate | undefined;
  /** The peer the handshake proved; `undefined` on a link that runs none, which is carried whole. */
  readonly reader: () => PeerId | undefined;
  readonly send: (cls: FrameClass, what: string, frame: Uint8Array) => void;
}

/**
 * The access records one link carries: every one held when it opens, and each as it is learned,
 * cut to what the far side is in, so none names a partition it is not. When the far side's own
 * access is learned or changes, what it may now read is sent again.
 *
 * A sealed event goes to a far side that is not in its partition too, to be carried on. Its
 * author's record for that partition goes with it, and each newer one after it.
 *
 * @returns `open` sends what is held; `beside` what goes with events about to leave; `close`
 *   stops following what is learned.
 */
export function createGrantExchange(deps: GrantExchangeDeps) {
  const { grants, gate, reader, send } = deps;
  /** By author, the sealed partitions whose events the far side was sent and is not in. */
  const carried = new Map<PeerId, Set<PartitionKey>>();
  const offer = (device: PeerId | undefined, wire: Uint8Array): void => {
    const beside = device && carried.get(device);
    const cut = gate === undefined ? wire : gate.discloses(reader(), wire, beside);
    if (cut !== undefined) send(KIND.grant, "grant", grantFrame(cut));
  };
  const open = (): void => {
    for (const wire of grants.allWires())
      offer(readGrantOrigin(wire).unwrapOr(undefined)?.device, wire);
  };
  const beside = (
    events: readonly SyncEvent[],
    /** Whether these answer what the far side says it lacks: a record sent before may be lost too. */
    { again }: { readonly again: boolean },
  ): void => {
    const authors = new Set<PeerId>();
    for (const event of events) {
      const partition = gate?.carries(reader(), event);
      if (partition === undefined) continue;
      const known = carried.get(event.peerId) ?? new Set();
      if (again || !known.has(partition)) authors.add(event.peerId);
      carried.set(event.peerId, known.add(partition));
    }
    for (const author of authors) {
      const wire = heldGrantWire(grants, author);
      if (wire !== undefined) offer(author, wire);
    }
  };
  const off = grants.onRegistered((grant, wire) => {
    if (gate !== undefined && grant.device === reader()) open();
    else offer(grant.device, wire);
  });
  return { open, beside, close: off };
}
