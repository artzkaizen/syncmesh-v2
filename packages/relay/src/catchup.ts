import type { Coverage, StoredEvent } from "@syncmesh/engine";
import type { PartitionKey, PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";

import { timed, trackCoverage } from "@syncmesh/engine";
import { isRelayable, relayEnvelope } from "@syncmesh/wire";

import type { AccessView } from "./access-view.js";
import type { Sender } from "./sender.js";
import type { Conversation } from "./state.js";

import { sendBlanks } from "./blank-offer.js";
import { pageFrame } from "./frames.js";
import { RELAY_GAP_LIMIT } from "./gap-limit.js";
import { readerCaughtUp, readerOffset } from "./reader-position.js";
import { refusedBelowFloor } from "./retention.js";
import { claimedCoverage, servesStanding } from "./shared-log.js";
import { sendStanding } from "./standing-send.js";

/**
 * What a filtered catch-up hands over at its end (D23): per author, how far the *unfiltered* run
 * ran contiguously above where the joiner asked from.
 *
 * Computed over what was scanned rather than over what was sent, because that is the only number
 * that answers the joiner's real question. Its own fold stops at the first sequence the filter
 * dropped, and nothing will ever fill that hole — the relay is declining to on purpose — so
 * without this the cursor pins there and the holdback stalls behind it forever.
 *
 * Contiguity is measured with the joiner's own tracker, so relay and client apply one rule and
 * cannot disagree about it. Two relays holding the same events answer the same number, which is
 * what stops a scoped cursor depending on which relay happened to serve it.
 */
function scannedCoverage(
  entries: readonly StoredEvent[],
  theirs: ReadonlyMap<PeerId, SeqNum>,
  scope: string,
): Coverage {
  const tracker = trackCoverage({ synced: new Map(theirs), local: new Map() });
  for (const entry of entries) tracker.note(entry.event);
  return { ...tracker.current(), scope };
}

/**
 * What a scan may stand above: every entry the filter dropped on purpose, and every admitted one
 * that can leave. An admitted entry with no envelope is a hole nothing will fill from here.
 */
const passable = (
  found: readonly StoredEvent[],
  admitted: readonly StoredEvent[],
): readonly StoredEvent[] => {
  const taken = new Set(admitted);
  return found.filter((entry) => !taken.has(entry) || isRelayable(entry));
};

/** What a catch-up needs of the socket it serves: what it may send, and what that slice is called. */
export interface CatchUpViewer {
  /**
   * Asks the authority what this socket may read (D24); `false` when the join was refused for it.
   * `true` at once, rather than a promise of it, when the room gates nothing.
   */
  readonly entitle: () => true | Promise<boolean>;
  /** The live filter, asked of history: the interest, then the gate. */
  readonly wants: (event: SyncEvent) => boolean;
  /** The slice the scan is true for — interest and entitlement — or `undefined` when nothing was filtered. */
  readonly scope: () => string | undefined;
  /**
   * The pages are on the socket: from here a pass-over can no longer outrun them. `claimed` is the
   * coverage they ended with, where there was one.
   */
  readonly paged: (claimed: Coverage | undefined, admitted: readonly StoredEvent[]) => void;
  /** A non-final page has delivered these entries beyond a gap, without claiming coverage. */
  readonly buffered?: (entries: readonly StoredEvent[]) => void;
  /** The partitions the socket's access names, in a grant-gated room; absent in an open one. */
  readonly partitions?: readonly PartitionKey[];
  /** The socket was refused, possibly by {@link wants} itself, so nothing scanned may be sent. */
  readonly closed: () => boolean;
}

/**
 * A catch-up's frames, and what did not make it into one.
 *
 * The second number exists because the first cannot carry it. A page is bytes; an entry the
 * relay could not build bytes for leaves no trace in a page, in the page count, or in the
 * admitted count that was taken before the envelopes were built — so without this, serving a
 * joiner a run with a hole in it and serving it a whole run produce identical reports.
 */
export interface Paged {
  readonly pages: readonly Uint8Array[];
  /** How many events each page carries. */
  readonly counts: readonly number[];
  /** Entries that can never leave this relay: no signature was stored, and nobody here can make one. */
  readonly unsendable: number;
}

/**
 * A page is no larger than this, where its events are more than one. A device counts a relay as gone
 * when no whole frame came for 2.5 keepalives, and a keepalive waits behind the page before it. On a
 * slow network a page of megabytes never arrived in that time: the device hung up, joined again from
 * where it stood, which was nowhere, and was sent the same page.
 */
const PAGE_BYTES = 32 * 1024;
/** A history is no more pages than this, so that they fit what a socket may have waiting. */
const MOST_PAGES = 256;

/** How many events from `index` on make one page: at least one, `pageSize` at most, and `most` bytes. */
const fitting = (
  wires: readonly Uint8Array[],
  index: number,
  pageSize: number,
  most: number,
): number => {
  let [count, bytes] = [0, 0];
  for (let at = index; at < wires.length && count < pageSize; at += 1) {
    bytes += wires[at]?.length ?? 0;
    if (count > 0 && bytes > most) break;
    count += 1;
  }
  return Math.max(count, 1);
};

/**
 * A joiner's history as frames: `pageSize` events each and no more than {@link PAGE_BYTES} where
 * that is fewer, grants on the first, and always at least
 * one page — its `more: false` is what releases the client's push-outstanding, so a client that
 * is already caught up still gets told so. One frame is not a transfer, it is a cliff (RFC-0010).
 *
 * The scoped coverage rides the last page rather than a frame of its own: it is only true once
 * every page before it has landed, and a separate frame could be applied when it was not.
 *
 * **An entry with no envelope is counted, not merely skipped.** The room already keeps such an
 * entry out of the cursors it advertises, so no joiner is told to stand above a hole — but
 * "correctly advertised" and "silently short" are the same wire, and only one of them is a
 * thing an operator can be told about. See {@link Paged.unsendable}.
 */
export function paged(
  entries: readonly StoredEvent[],
  grantWires: readonly Uint8Array[],
  pageSize: number,
  offset: number,
  scoped?: Coverage,
): Paged {
  const wires = entries.map(relayEnvelope).filter((w): w is Uint8Array => w !== undefined);
  const pages: Uint8Array[] = [];
  const counts: number[] = [];
  const total = wires.reduce((sum, wire) => sum + wire.length, 0);
  const most = Math.max(PAGE_BYTES, Math.ceil(total / MOST_PAGES));
  let index = 0;
  do {
    const count = fitting(wires, index, pageSize, most);
    const slice = wires.slice(index, index + count);
    const grantsForPage = index === 0 ? [...grantWires] : [];
    index += count;
    const more = index < wires.length;
    pages.push(pageFrame(grantsForPage, slice, more, offset, more ? undefined : scoped));
    counts.push(slice.length);
  } while (index < wires.length);
  return { counts, pages, unsendable: entries.length - wires.length };
}

/**
 * A shared scan is in author and sequence order. A long run behind a gap
 * must reach the validator before the next page can overflow the holdback.
 * The final page alone claims coverage and finishes catch-up.
 */
function sendPages(
  { room, sender }: Conversation,
  viewer: CatchUpViewer,
  {
    admitted,
    grants,
    offset,
    from,
    scoped,
  }: {
    readonly admitted: readonly StoredEvent[];
    readonly grants: readonly Uint8Array[];
    readonly offset: number;
    readonly from: ReadonlyMap<PeerId, SeqNum>;
    readonly scoped: Coverage | undefined;
  },
) {
  const chunked =
    room.store.shared?.partitionRun !== undefined && admitted.length > RELAY_GAP_LIMIT;
  const size = chunked ? Math.min(room.pageSize, RELAY_GAP_LIMIT) : room.pageSize;
  const history = paged(admitted, grants, size, offset, scoped);
  const sent = chunked && history.unsendable > 0 ? admitted.filter(isRelayable) : admitted;
  const contiguous = new Map<PeerId, SeqNum>();
  let start = 0;
  for (const [index, page] of history.pages.entries()) {
    sender.send(page);
    if (!chunked || index === history.pages.length - 1) continue;
    const count = history.counts[index] ?? size;
    const behind = sent.slice(start, start + count).filter(({ event }) => {
      const { peerId, seqNum } = event;
      if (seqNum > (contiguous.get(peerId) ?? from.get(peerId) ?? 0) + 1) return true;
      contiguous.set(peerId, seqNum);
      return false;
    });
    if (behind.length > 0) viewer.buffered?.(behind);
    start += count;
  }
  readerCaughtUp(sender);
  viewer.paged(scoped, start === 0 ? sent : sent.slice(start));
  return history;
}

/**
 * The catch-up half of a join, on the room's queue so its offset cannot move under it. The
 * interest arrives by value rather than read back from the socket: a second join landing while
 * this one is queued must not retarget the pages the first one asked for.
 *
 * The floor is checked here and not only at the join, because a retention sweep runs on this same
 * queue and only moves the floor when it resolves. A join that lands while one is in flight reads
 * the floor from before it, is greeted, and would then be paged the run the sweep had just taken
 * the bottom out of. Asked again at the head of the queue, the sweep has either finished or has
 * not started, and there is no third state.
 *
 * **The entitlement is asked off the queue**, and the scan queued once it is answered. The answer
 * comes from the authority's database, which the room does not own: asked on the queue, one slow
 * answer would hold every other socket's ingest, acks and fan-out behind it, and one that never
 * came would stop the room for good. Nothing is lost by asking first — until the answer, every
 * gated event is withheld live and not remembered, and the scan reads everything above `theirs`.
 *
 * In a grant-gated room the viewer also cuts the run to the partitions the joiner's grant names
 * (D40), and its scope names the interest cut to them — `entitledInterest`, which the device
 * computes from the same grant — so a device granted more later sees a wider scope than its
 * cursor's and re-pages, instead of keeping a cursor that silently skips everything it was not
 * allowed to see while it was narrower.
 */
export function sendCatchUp(
  conversation: Conversation,
  theirs: ReadonlyMap<PeerId, SeqNum>,
  viewer: CatchUpViewer,
  seat: {
    /** The position of this room's log the socket said it was last told. */
    readonly heard?: (sender: Sender) => number;
    /** Which access records the socket is handed; absent, every one the room holds. */
    readonly access?: AccessView | undefined;
  } = {},
): void {
  const { room, sender, refuse } = conversation;
  const scan = async (): Promise<void> => {
    const { shared } = room.store;
    // rows as they stand first, for a reader with nothing or one below the floor; the events
    // after them are paged from the positions those rows stand for (15.1 part 7). Where none
    // could be sent the room is a log and nothing more: a reader below its floor is refused
    const stood = servesStanding(room)
      ? await sendStanding(room, sender, {
          theirs,
          scope: viewer.scope(),
          partitions: viewer.partitions,
          wants: viewer.wants,
        })
      : undefined;
    if (stood === undefined && refusedBelowFloor(refuse, theirs, room.floor())) return;
    const from = stood ?? theirs;
    const [sizes, duration] = await timed(async () => {
      // a shared log answers the reader's own slice, and how far each author's run went as of it
      // Another room can commit while this scan awaits the database. Only advertise a
      // position the scan and the blank lookup below are both certain to cover.
      const offset = readerOffset(room, sender);
      const scanned =
        shared === undefined
          ? (await room.store.allSince(theirs)).map((entries) => ({ entries, runs: undefined }))
          : await shared.scan(from, viewer.partitions);
      if (scanned.isErr()) {
        refuse("store", scanned.error.message);
        return undefined;
      }
      const { entries: found, runs } = scanned.value;
      // narrowed at the sender: an event this device did not ask for, or was not admitted to,
      // never becomes a page
      const scope = viewer.scope();
      const admitted =
        scope === undefined ? found : found.filter((entry) => viewer.wants(entry.event));
      // an `admits` that threw refused the socket: its coverage would claim the event it did not
      // answer for, and pages without that coverage would be a run the device cannot place
      if (viewer.closed()) return undefined;
      // and said so, naming the entitlement as well as the interest (D24). An admitted entry that
      // can never leave is a hole in the scan, not a refusal: the coverage stops below it, as the
      // room's advertised cursors do, so a re-paged device never reads it as withheld (D45)
      const scoped =
        scope === undefined
          ? undefined
          : runs === undefined
            ? scannedCoverage(passable(found, admitted), theirs, scope)
            : claimedCoverage(runs, from, admitted, scope);
      // A reconnect repeats only the blanks above the last offset the reader heard.
      // Send repairs first, so losing the socket before a repair cannot skip it forever.
      const { partitions, wants } = viewer;
      const repaired = await sendBlanks(room, sender, {
        theirs,
        heard: seat.heard?.(sender) ?? 0,
        partitions,
        wants,
      });
      if (repaired.isErr()) {
        refuse("store", repaired.error.message, true);
        return undefined;
      }
      if (viewer.closed()) return undefined;
      const authors = new Set(admitted.map(({ event }) => event.peerId));
      const { pages, unsendable } = sendPages(conversation, viewer, {
        admitted,
        grants: seat.access?.paged(authors) ?? room.grants.all(),
        offset,
        from,
        scoped,
      });
      return { found: found.length, admitted: admitted.length, unsendable, pages: pages.length };
    });
    if (sizes === undefined) return;
    room.report({ type: "relay.catchup", sizes, duration });
  };
  const entitled = viewer.entitle();
  // an ungated room queues the scan where the join stood, exactly as it did before there was a gate
  if (entitled === true) room.enqueue(scan);
  else void entitled.then((admitted) => admitted && room.enqueue(scan));
}
