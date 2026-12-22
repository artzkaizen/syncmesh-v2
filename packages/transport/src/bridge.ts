import type { Ahead, Engine, Interest, StoredEvent, Unsubscribe } from "@syncmesh/engine";
import type { PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";
import type { CustodyReceipt, EventCrypto, GrantRegistry, Identity } from "@syncmesh/wire";

import { createHub, heldAhead, interestKey } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { decodeAndVerify } from "@syncmesh/wire";

import type { AnswerCarrier } from "./answers.js";
import type { CustodyDeps } from "./custody.js";
import type { Divergence } from "./divergence.js";
import type { FrameClass } from "./frame-parts.js";
import type { CursorsFrame } from "./frame.js";
import type { SnapshotDocs } from "./join-docs.js";
import type { SnapshotInstalled } from "./join.js";
import type { FrameLink } from "./link.js";
import type { BridgeError } from "./outbound.js";
import type { ReadGate } from "./read-gate.js";
import type { Rejoins } from "./rejoin.js";
import type { RouteTable } from "./routes.js";
import type { SnapshotFrame } from "./snap-frame.js";

import { controlFrames, createBridgeCustody } from "./custody.js";
import { createDispatch } from "./dispatch.js";
import { answerDigest } from "./divergence.js";
import { KIND } from "./frame-parts.js";
import { decodeFrame, grantFrame, grantRequestFrame, presenceFrame } from "./frame.js";
import { createGrantExchange } from "./grant-exchange.js";
import { blanksBelow } from "./hand-over.js";
import { createHoldback } from "./holdback.js";
import { announceProgress, createOutbound, outboundDeps } from "./outbound.js";
import { presenceSlot } from "./presence.js";
import { createRepage } from "./repage.js";
import { createRouteExchange } from "./route-exchange.js";
import { createSessionJoin } from "./session-join.js";
import { type Withheld } from "./withheld.js";
import { offerEvent, sendOwed, takeWithheld } from "./withhold.js";

export type { BridgeError } from "./outbound.js";
export { SendFailed, Unsendable } from "./outbound.js";

export interface BridgeOptions {
  readonly engine: Engine;
  readonly identity: Identity;
  readonly grants: GrantRegistry;
  readonly now?: () => Temporal.Instant;
  /** An ungranted peer asked to exist (flow A/B): forward it, or answer with `sendGrant`. Untrusted by definition. */
  readonly onGrantRequest?: (request: {
    readonly peerId: PeerId;
    readonly invite?: string;
  }) => void;
  /**
   * Whether this link is the one to carry a frame (E28). Absent, it carries everything — which
   * is what every link did before link admission, and what a link whose peer is not yet known
   * must keep doing.
   *
   * Only events are asked. Grants, cursors and the rest of the exchange are what makes a link a
   * link, and a link that stopped exchanging them to save a send would stop being one.
   */
  readonly carries?: (message: { readonly cls: FrameClass; readonly bytes: number }) => boolean;
  /** Out-of-order events held per author before a resync is forced. Default 512. */
  readonly gapLimit?: number;
  /**
   * The authority-visibility tables (D24): this link carries none of their events, serves none of
   * their rows in a snapshot, and leaves them out of the digests it compares.
   */
  readonly withheld?: Withheld;
  /** An ephemeral value arrived (D16): the store decides whether it is news. Never stored here. */
  readonly onPresence?: (wire: Uint8Array) => void;
  /**
   * The slice this link syncs. A digest exchange compares only when both sides name the
   * same one, so two peers holding different partitions never mistake that for divergence.
   */
  readonly interest?: Interest;
  /**
   * A join completed (RFC-0019): state arrived instead of history, and the coverage behind it is
   * now adopted. `provisional` says what it cost — the rows carried no per-event signatures.
   */
  readonly onSnapshot?: (installed: SnapshotInstalled) => void;
  /** Rows per page of a served snapshot; one page should be a reasonable write on a slow radio. */
  readonly rowsPerChunk?: number;
  /** This device's checkpoint certificate, relayed with any state it sends (book ch. 4). */
  readonly certificate?: () => Uint8Array | undefined;
  /** The documents behind a snapshot's rows, served and installed as checkpoints (E30 P5). */
  readonly snapshotDocs?: SnapshotDocs;
  /**
   * This device's storage lineage, for the custody receipts it signs (book ch. 10). A device
   * that lost its database and rebuilt announces a fresh one, so an author can tell "still
   * holding" from "holding again, having lost what it had". Absent, no receipt is issued —
   * signing custody without being able to say *which* store held it proves less than nothing.
   */
  readonly incarnation?: string;
  /** A verified receipt arrived for one of this device's own writes. */
  readonly onReceipt?: (receipt: CustodyReceipt) => void;
  /**
   * A verified refusal arrived for one of this device's own writes (D32): the far side parked it
   * and said why. Information only, never a gate; a relay room carries it too, to the author alone.
   */
  readonly onRefusal?: CustodyDeps["onRefusal"];
  /**
   * This device's routing table (book ch. 17). Given one, the bridge advertises what this
   * device can reach when the session opens, learns what the far side can, and forgets every
   * route through that peer when the link closes. Absent, nothing routes beyond one hop.
   */
  readonly routes?: RouteTable;
  /**
   * What this device can seal and open (book ch. 14). Given a key ring, an event in a sealed
   * partition leaves as an opaque payload and an arriving one is opened where a key exists.
   *
   * Absent, everything travels and arrives in the clear — which is what a device with no sealed
   * partition does, and what a relay does for one it holds no key for: it carries the envelope
   * whole, folds nothing out of it, and cannot read a value in it.
   */
  readonly crypto?: EventCrypto;
  /** What each peer may be sent (D40); absent, this link carries everything. */
  readonly readGate?: ReadGate;
  /** The peer the link's handshake proved, which is who the read gate judges (D40). */
  readonly peer?: PeerId;
  /** Whose checkpoint this device will believe; absent, every snapshot install stays provisional. */
  readonly trust?: PeerId;
  /**
   * The key holder's answers this device takes and carries (plan/api-redesign.md, 15.1 part 4).
   * Absent, an answer that arrives is dropped and none is handed on.
   */
  readonly answers?: AnswerCarrier;
  /**
   * The mesh's record of peers this device is below the compaction floor of (D46), shared so the
   * count of requests outlives each session. Absent, this bridge keeps its own.
   */
  readonly rejoins?: Rejoins;
  /**
   * The far side's fingerprints disagreed with ours for these tables, over a slice we both
   * named (RFC-0014). Repair is the caller's to run — `rowDigests` narrows it to rows.
   */
  readonly onDivergence?: (report: Divergence) => void;
}

/** One session over one link: grants first, then cursors, then events — with the gap rule. */
export interface Bridge {
  /** Re-requests from our last contiguous position; the recovery for any lost frame. */
  readonly resync: () => void;
  /**
   * Asks for state instead of history (RFC-0019). What a device with no log does on its first
   * session: the rows it is entitled to, and the coverage they stand for, rather than every
   * event that ever produced them.
   */
  readonly requestSnapshot: (interest?: Interest, adoptUnvouched?: boolean) => void;
  /** Asks the far side for a grant for this device (flow A step ②). */
  readonly requestGrant: (invite?: string) => void;
  /** Sends one grant's wire bytes now (the answer to a request). */
  readonly sendGrant: (wire: Uint8Array) => void;
  /** Sends one ephemeral value, byte-identical; a failure is dropped, never queued (D16). */
  readonly sendPresence: (wire: Uint8Array) => void;
  readonly onError: (cb: (error: BridgeError) => void) => Unsubscribe;
  /** Everything received so far is folded. */
  readonly flush: () => Promise<void>;
  readonly close: () => void;
}

/** Folds one batch, reporting a failure: whether it is durable now. */
const foldInto =
  (engine: Engine, report: (error: BridgeError) => void) =>
  async (batch: readonly StoredEvent[]): Promise<boolean> => {
    const folded = await engine.receiveBatch(batch);
    if (folded.isErr()) report(folded.error);
    return folded.isOk();
  };

/**
 * Ask once when a peer advertises a missing run. Two devices below each other's
 * trim floors can otherwise echo the same cursors until timers stop running.
 * Each fold announces progress independently, and resync still asks unconditionally.
 */
const missingRuns = (engine: Engine, self: PeerId) => {
  let requested = new Map<PeerId, SeqNum>();
  return (theirs: ReadonlyMap<PeerId, SeqNum>) => {
    const ours = engine.coverage().synced;
    const missing = new Map<PeerId, SeqNum>();
    let changed = false;
    for (const [author, seq] of theirs) {
      if (author === self || (ours.get(author) ?? 0) >= seq) continue;
      missing.set(author, seq);
      if (requested.get(author) !== seq) changed = true;
    }
    requested = missing;
    return changed;
  };
};

export function bridgeFramedLink(link: FrameLink, options: BridgeOptions): Bridge {
  const { engine, identity, grants, onPresence, gapLimit = 512, routes } = options;
  const { interest, onDivergence, withheld } = options;
  const scope = interestKey(interest ?? {});
  const now = options.now ?? (() => Temporal.Now.instant());
  const errors = createHub<BridgeError>();
  const sendControl: CustodyDeps["send"] = (cls, what, frame) => send(cls, what, frame);
  const custody = createBridgeCustody(options, { now, send: sendControl, errors: errors.emit });
  const control = controlFrames(options, { custody, errors: errors.emit });
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  /** Whose link this is, learned from the cursors they send; `undefined` until they speak. */
  let farSide: PeerId | undefined;
  /**
   * Who the read gate judges (D40): the peer the handshake proved — never the name a frame gives,
   * which anyone on the link can write. A link with no handshake has none, and is carried whole.
   */
  const reader = (): PeerId | undefined => options.peer;
  const needsRequest = missingRuns(engine, identity.peerId);
  const repage = createRepage({ engine, gate: options.readGate, interest, peer: reader });

  const routing = createRouteExchange({ farSide: () => farSide, routes });
  const out = createOutbound(outboundDeps(link, options, scope, errors));
  const { send, drain, encodeEnvelope, sendDigest, cursorsAfter } = out;
  const sendCursors = (): void => void (queue = cursorsAfter(queue, repage.asks));

  // every frame of the exchange travels under the one snapshot tag, so they stay in the order
  // the exchange needs — a page ahead of the manifest that names it is a page thrown away
  const sendSnapshot = (what: string, bytes: Uint8Array) => send(KIND.snapshot, what, bytes);
  const { join, rejoin } = createSessionJoin(options, sendSnapshot, reader, errors.emit);

  const holdback = createHoldback(engine, gapLimit);
  const fold = foldInto(engine, errors.emit);
  const receiveEvent = (wire: Uint8Array): void => {
    const verified = decodeAndVerify(wire, options.crypto);
    if (verified.isErr()) {
      errors.emit(verified.error);
      return;
    }
    // a re-page's answer below the cursor: the holdback would drop it as already held (D40).
    // So it would a blank of a write this device holds, which stands at an id it has passed
    const direct = repage.direct(verified.value.event) || verified.value.event.blank !== undefined;
    if (!direct && holdback.put(verified.value)) {
      resync();
      return;
    }
    queue = queue.then(async () => {
      const author = verified.value.event.peerId;
      const ready = direct ? [verified.value] : holdback.drain(author);
      if (ready.length === 0 || !(await fold(ready))) return;
      // durable now, so the claim can be signed: a cursor says this and proves none of it — and
      // a re-page's answer below the cursor vouches for no run
      if (!direct) custody.vouch(author);
      // and what this batch parked, said back to whoever offered it (D32)
      custody.refuse(ready);
    });
  };

  const onCursors = (frame: CursorsFrame): void => {
    const { from, cursors: theirs, ahead: theirAhead, floor, schemaVersion } = frame;
    // the far side names itself in its cursors; that is how this link learns whose it is
    farSide = from;
    engine.acknowledge(from, theirs, now(), schemaVersion);
    queue = queue.then(async () => {
      const entries = await engine.eventsSince(theirs);
      if (entries.isErr()) {
        errors.emit(entries.error);
        return;
      }
      // an event they said they already hold above their cursor is not sent again: without that,
      // a peer parking one event it cannot read (D13) is sent the whole tail above the hole on
      // every exchange, and answers with the same cursor every time
      const owed = entries.value.filter((e) => !heldAhead(theirAhead, e));
      const gates = {
        gate: options.readGate,
        peer: reader(),
        withheld,
        encodeEnvelope,
        send,
        beside: access.beside,
      };
      sendOwed(owed, gates, await blanksBelow(engine, from, theirs));
      sendDigest();
      // still parked, said again: a peer told we hold it above our cursor never re-offers it,
      // so the cursor exchange is the only moment left to repeat the refusal to its author
      custody.repeat(from);
      if (needsRequest(theirs)) sendCursors();
      // below their floor, nothing above can reach us: state is the only answer (D46). The
      // proved peer where there is one, the named one otherwise — as the read gate judges
      rejoin.onCursors(reader() ?? from, theirs, floor);
    });
  };

  const digestDeps = {
    engine,
    identity,
    interest,
    scope,
    ...omitUndefined({ withheld }),
    queued: (run: () => void) => void (queue = queue.then(run)),
  };
  if (onDivergence !== undefined) Object.assign(digestDeps, { onDivergence });
  const onDigest = answerDigest(digestDeps);

  const dispatchHandlers = {
    queued: (run: () => Promise<void> | void) => void (queue = queue.then(run)),
    onCursors,
    onEvent: receiveEvent,
    onDigest: (...digest: Parameters<typeof onDigest>) => {
      onDigest(...digest);
      queue = queue.then(repage.answered);
    },
    onSnapshot: (frame: SnapshotFrame) => join.dispatch(frame),
    onWithheld: (scope: string, named: Ahead) => {
      const intake = { engine, gate: options.readGate, from: reader(), drain: holdback.drain };
      queue = queue.then(() => takeWithheld(intake, scope, named));
    },
    routing,
    control,
  };
  if (onPresence !== undefined) Object.assign(dispatchHandlers, { onPresence });
  const dispatch = createDispatch(dispatchHandlers);

  const offFrame = link.onFrame((bytes) => {
    if (closed) return;
    const frame = decodeFrame(bytes);
    if (frame.isErr()) errors.emit(frame.error);
    else dispatch(frame.value);
  });

  /** A newly learned grant propagates live — including the answer to a grant-request. */
  const access = createGrantExchange({ grants, gate: options.readGate, reader, send });
  const offRegistered = grants.onRegistered((grant) => {
    // our own grant widened past what our cursors describe: ask this link again, from nothing
    if (grant.device === identity.peerId && repage.stale()) resync();
  });
  const offOutbound = engine.onOutbound((event: SyncEvent) =>
    offerEvent(event, options, reader(), send, access.beside),
  );
  const offProgress = announceProgress(engine, sendCursors);

  /**
   * Queued, so the events that arrived with the digest are folded before it is answered — which
   * is what makes it the last frame of the exchange rather than merely the last one sent.
   */
  const resync = sendCursors;

  /** What this device can reach, as the far side should record it: split horizon applied. */
  const sendRoutes = (): void => {
    if (closed) return;
    const frame = routing.advertisement();
    if (frame !== undefined) send(KIND.routes, "routes", frame);
  };

  /**
   * Queued behind the cursors rather than sent beside them. The cursors go out on the work
   * queue — they read the log first — so a synchronous advertisement would overtake them and
   * arrive at a peer that has not yet learned whose link this is, which drops it.
   */
  const scheduleRoutes = (): void => void (queue = queue.then(sendRoutes));

  // session open: grants first, always; then our cursors, which is how the far side learns
  // whose link this is; then our routes, which are meaningless until it does — an ad that
  // arrives before the cursors names a next hop the receiver cannot identify, and is dropped.
  access.open();
  resync();
  scheduleRoutes();
  // a route learned on another link is one this peer may want: that is how a chain converges
  const offRoutes = routes?.onChange(scheduleRoutes) ?? (() => undefined);

  return {
    resync,
    requestSnapshot: join.request,
    requestGrant: (invite) =>
      send(KIND.grantRequest, "grant-request", grantRequestFrame(identity.peerId, invite)),
    sendGrant: (wire) => send(KIND.grant, "grant", grantFrame(wire)),
    // ordered after the events, and its failure swallowed rather than reported: on a full radio
    // a dropped ephemeral is the correct outcome, not an error (D16)
    // and slotted: a radio that backs up keeps this author's newest value per topic, not a queue
    sendPresence: (wire) =>
      send(KIND.presence, "presence", presenceFrame(wire), presenceSlot(wire)),
    onError: errors.subscribe,
    flush: async () => {
      drain();
      await queue;
      drain();
    },
    close: () => {
      // what was offered still leaves: a frame dropped here would be one no resync knows to ask
      // for, and the link is the only thing entitled to refuse it
      drain();
      closed = true;
      offFrame();
      offRegistered();
      access.close();
      offOutbound();
      offProgress();
      offRoutes();
      rejoin.close();
      // this link is gone, so every route that went through it is: the next attempt re-routes
      routing.lost();
      link.close?.();
    },
  };
}
