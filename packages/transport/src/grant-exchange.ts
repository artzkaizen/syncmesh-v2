import type { PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { GrantRegistry } from "@syncmesh/wire";

import { heldGrantWire, readGrantOrigin } from "@syncmesh/wire";

import type { FrameClass } from "./frame-parts.js";
import type { ReadGate } from "./read-gate.js";
import type { RecordsSaid } from "./records.js";

import { READS_RECORDS, READS_SHORT } from "./bundle.js";
import { KIND } from "./frame-parts.js";
import { grantFrame } from "./frame.js";
import { packedGrants } from "./packed.js";
import { createRecordAsking } from "./record-asking.js";
import { nameRecord, recordsFrame } from "./records.js";

/** What handing one link's far side the access records it may read needs. */
export interface GrantExchangeOptions {
  readonly grants: GrantRegistry;
  /** Absent, the far side is handed every record whole, as every mesh with no issuer hands them. */
  readonly readGate?: ReadGate;
  /** What the far side said it can read (`bundle.ts`). */
  readonly reads?: () => number;
}

/** So few records are handed over as they are: naming them first would cost a turn and save nothing. */
const FEW = 8;
/** Records that become known together are mentioned together. */
const GATHER_MS = 100;

/**
 * The access records one link carries: those the far side lacks of the ones held when it opens, and
 * each as it is learned, cut to what the far side is in, so none names a partition it is not. When
 * the far side's own access is learned or changes, what it may now read is offered again.
 *
 * Where there are many, they are mentioned by name and the far side asks for what it lacks: in a
 * crowd of a thousand each of its neighbours has all thousand, and it needs each of them once.
 *
 * A sealed event goes to a far side that is not in its partition too, to be carried on. Its
 * author's record for that partition goes with it, and each newer one after it.
 *
 * @returns `open` offers what is held; `beside` sends what goes with events about to leave; `heard`
 *   takes what the far side says of records; `close` stops following what is learned.
 *
 * @param reader The peer the handshake proved; `undefined` on a link that runs none, which is carried
 *   whole.
 */
export function createGrantExchange(
  { grants, readGate: gate, reads = () => 0 }: GrantExchangeOptions,
  reader: () => PeerId | undefined,
  send: (cls: FrameClass, what: string, frame: Uint8Array) => void,
) {
  /** By author, the sealed partitions whose events the far side was sent and is not in. */
  const carried = new Map<PeerId, Set<PartitionKey>>();
  /** What this side was sent on this link, handed over itself, or said that it has. */
  const known = new Set<string>();
  /** Whose records those are: the far side knows these devices. */
  const met = new Set<PeerId>();
  /** Mentioned and not asked for yet, by name. */
  const offered = new Map<string, Uint8Array>();
  let gathering: ReturnType<typeof setTimeout> | undefined;

  const cut = (device: PeerId | undefined, wire: Uint8Array): Uint8Array | undefined =>
    gate === undefined ? wire : gate.discloses(reader(), wire, device && carried.get(device));
  const knows = (wire: Uint8Array): void => {
    known.add(nameRecord(wire));
    offered.delete(nameRecord(wire));
    const device = readGrantOrigin(wire).unwrapOr(undefined)?.device;
    if (device !== undefined) met.add(device);
  };
  const hand = (...wires: readonly Uint8Array[]): void => {
    wires.forEach(knows);
    const frames = reads() < READS_SHORT ? wires.map(grantFrame) : packedGrants(wires, grantFrame);
    for (const frame of frames) send(KIND.grant, "grant", frame);
  };
  const say = (said: RecordsSaid): void => send(KIND.records, "records", recordsFrame(said));
  const mention = (): void => {
    gathering = undefined;
    if (offered.size > 0) say({ kind: "mention", names: [...offered.keys()] });
  };
  const offer = (device: PeerId | undefined, wire: Uint8Array): void => {
    const own = cut(device, wire);
    if (own === undefined || known.has(nameRecord(own))) return;
    if (reads() < READS_RECORDS || grants.allWires().length <= FEW) return hand(own);
    offered.set(nameRecord(own), own);
    gathering ??= setTimeout(mention, GATHER_MS);
  };
  const open = (): void => {
    for (const wire of grants.allWires())
      offer(readGrantOrigin(wire).unwrapOr(undefined)?.device, wire);
    // two that pass each other have no time to lose
    clearTimeout(gathering);
    mention();
  };
  const authors = (
    events: readonly SyncEvent[],
    again: boolean,
  ): ReadonlyMap<PeerId, { readonly again: boolean }> => {
    const found = new Map<PeerId, { readonly again: boolean }>();
    for (const event of events) {
      const partition = gate?.carries(reader(), event);
      if (partition !== undefined) {
        const before = carried.get(event.peerId) ?? new Set();
        if (again || !before.has(partition)) found.set(event.peerId, { again });
        carried.set(event.peerId, before.add(partition));
        // mentioned and not taken yet: nobody could tell that this one was allowed to write
      } else if (offered.size > 0 && !found.has(event.peerId))
        found.set(event.peerId, { again: false });
    }
    return found;
  };
  const asking = createRecordAsking({
    holds: () =>
      new Set(
        grants.allWires().flatMap((wire) => {
          const own = cut(readGrantOrigin(wire).unwrapOr(undefined)?.device, wire);
          return [nameRecord(wire), ...(own === undefined ? [] : [nameRecord(own)])];
        }),
      ),
    of: grants,
    say,
  });
  const off = grants.onRegistered((grant, wire) => {
    if (gate !== undefined && grant.device === reader()) open();
    else offer(grant.device, wire);
  });
  return {
    open,
    beside: (
      events: readonly SyncEvent[],
      /** Whether these answer what the far side says it lacks: a record sent before may be lost too. */
      { again }: { readonly again: boolean },
    ): void => {
      for (const [author, how] of authors(events, again)) {
        const wire = heldGrantWire(grants, author);
        const own = wire && cut(author, wire);
        if (own !== undefined && (how.again || !known.has(nameRecord(own)))) hand(own);
      }
    },
    /** The far side handed this over, or was shown it before the session began. */
    knows,
    /** Whether the far side holds a record of this device. */
    knowsOf: (device: PeerId): boolean => met.has(device),
    heard: (said: RecordsSaid): void => {
      if (said.kind === "mention") return asking.mentioned(said.names);
      const asked = said.names.flatMap((name) => offered.get(name) ?? []);
      hand(...asked);
      const later = new Set(said.later);
      for (const [name, wire] of offered) if (!later.has(name)) knows(wire);
    },
    close: (): void => {
      off();
      clearTimeout(gathering);
      asking.close();
    },
  };
}
