import type { Interest } from "@syncmesh/engine";
import type { Cursors } from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";

import { entitledInterest, matchesInterest, scopeText } from "@syncmesh/engine";
import { grantFrame } from "@syncmesh/transport";

import type { Entitlement } from "./admission.js";
import type { CatchUpViewer } from "./catchup.js";
import type { Sender } from "./sender.js";
import type { Offered, Repair, RoomState } from "./state.js";

import { createAccessView } from "./access-view.js";
import { admitted } from "./admission.js";
import { pageFrame } from "./frames.js";
import { createRunClaims } from "./shared-log.js";

/** An empty page after a repair keeps the seat's scope and advances no author's run. */
const repairPosition = (position: number, scope: string | undefined) =>
  pageFrame(
    [],
    [],
    false,
    position,
    scope === undefined
      ? undefined
      : {
          synced: new Map<PeerId, SeqNum>(),
          local: new Map<PeerId, SeqNum>(),
          scope,
        },
  );

/** What one join asked for, and how the socket says no when the authority cannot answer. */
export interface Viewing {
  readonly peer: PeerId;
  readonly interest: Interest | undefined;
  /** What the socket said it holds at its join; read by a room over a shared log. */
  readonly cursors?: Cursors;
  /** Whether the socket has already hung up, so an answer arriving after it is dropped. */
  readonly closed: () => boolean;
  readonly refuse: (code: string, message: string, fatal?: boolean) => void;
  /**
   * In a grant-gated room (D40), the seat's own answer — the grant it sat down under, which may
   * have lapsed since — and the partitions that grant names, which the scope is cut to. Absent in
   * an open room.
   */
  readonly seat?: {
    readonly wants: (event: SyncEvent) => boolean;
    readonly partitions: readonly PartitionKey[];
  };
}

/**
 * One socket's view of the room (D23, D24, D40): which events it is sent, which it is withheld, and
 * how it is told that the relay passed over what it was withheld — so the author's later events
 * are not held behind a hole nothing will fill. One per join; a re-join starts a fresh one.
 */
export function createViewer(room: RoomState, sender: Sender, viewing: Viewing) {
  const { peer, interest, seat } = viewing;
  /** Which access records the socket is handed: every one in an open room. */
  const access = seat && createAccessView(room, { device: peer, partitions: seat.partitions });
  /**
   * What the authority said this socket may read of the gated tables; `undefined` until it has
   * said, and every gated event is withheld until then — the catch-up that follows the answer
   * pages what was withheld while it was being asked.
   */
  let entitlement: Entitlement | undefined;
  /** This socket's catch-up has been sent, so a pass-over can no longer outrun its pages. */
  let paged = false;
  /** Per author, the highest sequence withheld from this socket since it was last told so. */
  const withheld = new Map<PeerId, SeqNum>();
  /** A pass-over is waiting on the room's queue, so a run of withheld events costs one frame. */
  let queued = false;

  /**
   * An empty last page with a coverage scoped to this socket's interest and entitlement: *"for
   * your slice, you hold everything of these authors' below N"*. The same frame a filtered
   * catch-up ends with, so a device reads it with the code that already adopts one (D23).
   *
   * Claimed only up to the room's contiguous run, and only where that run has reached what was
   * withheld. Everything below it was paged to this socket, sent live, or withheld — and a claim
   * above it would cover an event the room has not heard yet, which the device would then drop as
   * already held when it arrived. An author whose run still stops below a hole stays owed, and the
   * event that fills the hole is offered here like any other, which asks again.
   */
  const passOver = (): number => {
    const named = scope();
    // nothing is withheld from a socket that filters nothing, so this is always a scope
    if (named === undefined) return 0;
    const cursors = room.cursors();
    const synced = new Map<PeerId, SeqNum>();
    for (const [author, owed] of withheld) {
      const run = cursors.get(author);
      if (run === undefined || run < owed) continue;
      withheld.delete(author);
      synced.set(author, run);
    }
    if (synced.size === 0) return 0;
    sender.send(
      pageFrame([], [], false, room.offset(), { synced, local: new Map(), scope: named }),
    );
    return 1;
  };

  /** An author's access record, ahead of the first event of theirs this socket is sent. */
  const handRecord = (author: PeerId): void => {
    const record = access?.before(author);
    if (record !== undefined) sender.send(grantFrame(record));
  };

  /**
   * Live fan-out obeys the same interest, grant and gate the catch-up did. An `admits` that
   * throws refuses the socket, so nothing after it — no page, no pass-over — claims the event as
   * held, and the join that follows asks again from the device's cursor. A socket already refused
   * wants nothing, so a broken `admits` costs one warning per join and not one per event.
   */
  const wants = (event: SyncEvent): boolean =>
    !viewing.closed() &&
    (seat === undefined || seat.wants(event)) &&
    (interest === undefined || matchesInterest(interest, event)) &&
    admitted(room.gate, entitlement, event).match({
      ok: (yes) => yes,
      err: (error) => {
        // an app bug the room survives; the device's own error frame does not reach the operator
        room.said.log.warn(
          "relay.notice",
          "admits threw on an event; the socket is refused until it joins again",
          { fields: room.said.named({ peer, event: event.id }), cause: error.cause },
        );
        viewing.refuse("admission", error.message, true);
        return false;
      },
    });

  /**
   * A sent event that filled a hole under events already in the room: the author's run now
   * reaches past it, and what this socket was passed over above it — in its catch-up, or live
   * before the hole filled — is owed a pass-over too, since the one it got stopped at the hole and
   * nothing else would say it again (D40).
   */
  const fills = (event: SyncEvent): void => {
    const run = room.cursors().get(event.peerId);
    if (run === undefined || run <= event.seqNum) return;
    const before = withheld.get(event.peerId);
    if (before === undefined || run > before) withheld.set(event.peerId, run);
  };

  /** What a grant-gated room serves this socket: the interest cut to its grant (D40). */
  const served = seat === undefined ? interest : entitledInterest(interest, seat.partitions);
  const scope = (): string | undefined =>
    served === undefined && entitlement === undefined
      ? undefined
      : scopeText(served, entitlement?.scope);

  const { shared } = room.store;
  /** Over a shared log: how far each author's run goes, said to this socket as it moves. */
  const claims =
    shared === undefined
      ? undefined
      : createRunClaims({
          shared,
          partitions: seat?.partitions,
          scope,
          send: (frame) => sender.send(frame),
          unsent: (author) => room.unsent.get(author),
        });
  /** The authors whose run is to be said on the room's queue, over a shared log. */
  const moved = new Set<PeerId>();
  /** Queues the socket being told how far `author`'s run goes; answers the frames that will cost. */
  const nudge = (author: PeerId): number => {
    if (claims === undefined || !paged || viewing.closed()) return 0;
    moved.add(author);
    if (queued) return 0;
    queued = true;
    room.enqueue(async () => {
      queued = false;
      const authors = [...moved];
      moved.clear();
      if (!viewing.closed()) for (const each of authors) claims.claim(each);
    });
    // charged now, for the frame the queue will send: by then the write that caused it is gone
    return 1;
  };

  /** Sends a live event and its repair together. Zero means the read failed and the socket closed. */
  const deliver = (frame: Uint8Array, event: SyncEvent, repair?: Repair) => {
    if (repair !== undefined && repair.isErr()) {
      viewing.refuse("store", repair.error.message, true);
      return 0;
    }
    handRecord(event.peerId);
    sender.send(frame);
    if (repair === undefined) return 1;
    sender.send(repair.value.rows);
    // Before catch-up the real last page carries the offset. An empty last page here
    // would tell the session to start pushing outstanding writes too soon.
    if (!paged) return 2;
    sender.send(repairPosition(repair.value.position, scope()));
    return 3;
  };

  const catchUp: CatchUpViewer = {
    entitle: () => {
      const gate = room.gate;
      if (gate === undefined) return true;
      return gate.entitle(peer).then((answer) => {
        if (viewing.closed()) return false;
        if (answer.isErr()) {
          viewing.refuse("admission", answer.error.message, true);
          return false;
        }
        entitlement = answer.value;
        return true;
      });
    },
    wants,
    // only a filtered run needs the coverage: an unfiltered one leaves the joiner's own fold able
    // to compute the same number
    scope,
    buffered: (entries) => claims?.paged(entries),
    paged: (claimed, admitted) => {
      paged = true;
      claims?.seed(viewing.cursors ?? new Map());
      claims?.seed(claimed?.synced ?? new Map());
      claims?.paged(admitted);
    },
    closed: viewing.closed,
    ...(seat !== undefined && { partitions: seat.partitions }),
  };

  return {
    catchUp,
    /** Which access records this socket is handed; `undefined` where it is handed every one. */
    access,
    /**
     * One live event: sent when wanted, otherwise withheld and remembered. Returns what it put on
     * this socket, so the sender can be charged for the frames its write caused (gap audit №7).
     *
     * A withheld event is not answered at once. The pass-over waits on the room's queue, so a burst
     * of events this socket does not want costs it one frame rather than one each — and a wanted
     * event of an owed author sends it straight away, behind itself, so that event never waits in
     * the device's holdback for the queue to drain.
     */
    nudge,
    offer: (frame: Uint8Array, event: SyncEvent, repair?: Repair): Offered => {
      if (claims !== undefined) {
        // over a shared log nothing is withheld to be passed over: the socket is sent its own
        // slice, and told how far a run goes when an event does not follow what it holds
        // a run said to a socket that is not sent the event is a send its writer caused
        if (!wants(event)) return { sent: false, frames: nudge(event.peerId) };
        const frames = deliver(frame, event, repair);
        if (frames === 0) return { sent: false, frames: 1 };
        return { sent: true, frames: frames + (paged ? claims.sent(event) : 0) };
      }
      if (wants(event)) {
        handRecord(event.peerId);
        sender.send(frame);
        if (paged) fills(event);
        return { sent: true, frames: 1 + (withheld.has(event.peerId) ? passOver() : 0) };
      }
      // before the catch-up the scan covers it, and its coverage says so; a pass-over sent then
      // could land ahead of the pages and claim events they have not delivered yet. A refused
      // socket is owed nothing: its next join is paged from its own cursor
      if (!paged || viewing.closed()) return { sent: false, frames: 0 };
      const before = withheld.get(event.peerId);
      if (before === undefined || event.seqNum > before) withheld.set(event.peerId, event.seqNum);
      if (queued) return { sent: false, frames: 0 };
      queued = true;
      room.enqueue(async () => {
        queued = false;
        if (!viewing.closed()) passOver();
      });
      // charged now, for the frame the queue will send: by then the write that caused it is gone
      return { sent: false, frames: 1 };
    },
  };
}
