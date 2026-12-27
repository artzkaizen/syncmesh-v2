import type { PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { GrantRegistry } from "@syncmesh/wire";

import { heldGrantWire, readGrantOrigin } from "@syncmesh/wire";

import type { FrameClass } from "./frame-parts.js";
import type { ReadGate } from "./read-gate.js";
import type { RecordsSaid } from "./records.js";
import type { Beside } from "./withhold.js";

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
  /** What each mention named that is not answered yet, by a number no other link begins with. */
  const mentions = new Map<number, readonly string[]>();
  let mentioned = Math.floor(Math.random() * 2 ** 30);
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
    if (offered.size === 0) return;
    const names = [...offered.keys()];
    mentioned += 1;
    mentions.set(mentioned, names);
    say({ id: mentioned, kind: "mention", names });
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
  /** Every record held, as the far side would be handed it, by name. */
  const named = (): ReadonlyMap<string, Uint8Array> =>
    new Map(
      grants.allWires().flatMap((wire) => {
        const own = cut(readGrantOrigin(wire).unwrapOr(undefined)?.device, wire);
        return own === undefined ? [] : [[nameRecord(own), own] as const];
      }),
    );
  /** Hands over what is asked for, once more where it did not get there the first time. */
  const answer = (names: readonly string[]): void => {
    const isLost = names.some((name) => !offered.has(name) && known.has(name));
    const lost = isLost ? named() : undefined;
    hand(...names.flatMap((name) => offered.get(name) ?? lost?.get(name) ?? []));
  };
  /** The far side has what a mention named, but for what it says it lacks still. */
  const answered = (to: number | undefined, later: ReadonlySet<string>): void => {
    // what was learned since that mention it cannot have answered for
    const names = to === undefined ? [...mentions.values()].flat() : (mentions.get(to) ?? []);
    for (const name of names) {
      const wire = offered.get(name);
      if (wire !== undefined && !later.has(name)) knows(wire);
    }
    for (const id of mentions.keys()) if (to !== undefined && id < to) mentions.delete(id);
  };
  const asking = createRecordAsking({
    holds: () => new Set([...named().keys(), ...grants.allWires().map(nameRecord)]),
    of: grants,
    say,
  });
  const off = grants.onRegistered((grant, wire) => {
    if (gate !== undefined && grant.device === reader()) open();
    else offer(grant.device, wire);
  });
  return {
    open,
    beside: (...[events, { again }]: Parameters<Beside>): void => {
      for (const [author, how] of authors(events, again)) {
        const wire = heldGrantWire(grants, author);
        const own = wire && cut(author, wire);
        if (own !== undefined && (how.again || !known.has(nameRecord(own)))) hand(own);
      }
    },
    /** The far side does not know a device whose writes it was sent: what it was handed was lost. */
    introduce: (device: PeerId): void => {
      const wire = heldGrantWire(grants, device);
      const own = wire && cut(device, wire);
      if (own !== undefined) hand(own);
    },
    /** The far side handed this over, or was shown it before the session began. */
    knows,
    /** Whether the far side holds a record of this device. */
    knowsOf: (device: PeerId): boolean => met.has(device),
    heard: (said: RecordsSaid): void => {
      if (said.kind === "mention") return asking.mentioned(said.names, said.id);
      answer(said.names);
      answered(said.to, new Set(said.later));
    },
    close: (): void => {
      off();
      clearTimeout(gathering);
      asking.close();
    },
  };
}
