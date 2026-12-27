import type { Ahead, Engine, Interest, StoredEvent, Unsubscribe } from "@syncmesh/engine";
import type { PeerId, SyncEvent } from "@syncmesh/kernel";
import type { CustodyReceipt, EventCrypto, GrantRegistry, Identity } from "@syncmesh/wire";

import { createHub, interestKey } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { AnswerCarrier } from "./answers.js";
import type { CustodyDeps } from "./custody.js";
import type { FrameHandlers } from "./dispatch.js";
import type { Divergence } from "./divergence.js";
import type { FrameClass } from "./frame-parts.js";
import type { CursorsFrame } from "./frame.js";
import type { SnapshotDocs } from "./join-docs.js";
import type { SnapshotInstalled } from "./join.js";
import type { FrameLink } from "./link.js";
import type { Asks, MovedFrame } from "./moved.js";
import type { BridgeError } from "./outbound.js";
import type { ReadGate } from "./read-gate.js";
import type { Rejoins } from "./rejoin.js";
import type { RouteTable } from "./routes.js";
import type { SnapshotFrame } from "./snap-frame.js";

import { READS_AHEAD } from "./bundle.js";
import { controlFrames, createBridgeCustody } from "./custody.js";
import { createDispatch, createReader } from "./dispatch.js";
import { answerDigest } from "./divergence.js";
import { KIND } from "./frame-parts.js";
import { createGrantExchange } from "./grant-exchange.js";
import { createHandouts } from "./handouts.js";
import { createHoldback } from "./holdback.js";
import { createIntake } from "./intake.js";
import { createMissing } from "./missing-runs.js";
import { createConfirming, createOffered } from "./offered.js";
import { announceProgress, createOutbound, outboundDeps } from "./outbound.js";
import { createOwing } from "./owing.js";
import { createRepage } from "./repage.js";
import { createRouteExchange } from "./route-exchange.js";
import { createSessionJoin } from "./session-join.js";
import { createShortNames } from "./short-names.js";
import { type Withheld } from "./withheld.js";
import { offerEvent, takeWithheld } from "./withhold.js";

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
  /** The access records the two ends showed each other before the session began. */
  readonly shown?: readonly Uint8Array[];
  /** Whether the far side reads frames that were put together (`bundle.ts`); absent, it does not. */
  readonly reads?: () => number;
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
  /** Everything received so far is folded, and what it gives this device to say has left. */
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
 * Reads what comes over a link, and tells each of `waiting` when the link is at work on a part of a
 * frame: nothing is overdue meanwhile.
 */
const hear = (
  link: FrameLink,
  read: (bytes: Uint8Array) => void,
  waiting: readonly { readonly busy: () => void }[],
): Unsubscribe => {
  const offs = [link.onFrame(read), link.onBusy?.(() => waiting.forEach((each) => each.busy()))];
  return () => offs.forEach((off) => off?.());
};

export function bridgeFramedLink(link: FrameLink, options: BridgeOptions): Bridge {
  const { engine, identity, grants, onPresence, routes, interest, withheld } = options;
  const scope = interestKey(interest ?? {});
  const now = options.now ?? (() => Temporal.Now.instant());
  const errors = createHub<BridgeError>();
  const told = { errors: errors.emit, onUnknown: (who: PeerId): void => access.introduce(who) };
  const custody = createBridgeCustody(options, { ...told, now, send: (...said) => send(...said) });
  const showed = (wire: Uint8Array): void => access.knows(wire);
  const control = controlFrames(options, { custody, errors: errors.emit, showed });
  let [queue, closed]: [Promise<unknown>, boolean] = [Promise.resolve(), false];
  /** Whose link this is, learned from the cursors they send; `undefined` until they speak. */
  let farSide: PeerId | undefined;
  /**
   * Who the read gate judges (D40): the peer the handshake proved — never the name a frame gives,
   * which anyone on the link can write. A link with no handshake has none, and is carried whole.
   */
  const reader = (): PeerId | undefined => options.peer;
  const gate = options.readGate;
  /** Whether the far side asks for the events of whom it names, and is asked so. */
  const namesWhom = (): boolean => (options.reads?.() ?? 0) >= READS_AHEAD;
  const missing = createMissing({
    ask: (asks) => say(asks),
    engine,
    namesWhom,
    self: identity.peerId,
  });
  const repage = createRepage({ engine, gate, interest, peer: reader });

  const out = createOutbound({
    ...outboundDeps(link, options, scope, errors),
    knows: (peer) => access.knowsOf(peer),
  });
  const { send, drain, encodeEnvelope, sendDigest, cursorsAfter } = out;
  /** A newly learned grant propagates live — including the answer to a grant-request. */
  const access = createGrantExchange(options, reader, send);
  const routing = createRouteExchange({
    farSide: () => farSide,
    routes,
    send: (frame) => send(KIND.routes, "routes", frame),
  });
  const say = (how?: "moved" | Asks, beside?: () => void): void =>
    void (queue = cursorsAfter(queue, repage.asks, beside, how, repage.all));
  // it is told as well where this device stands: what it said last may be what was lost
  const offered = createOffered((frame) => closed || (say(), onCursors(frame)));
  const confirming = createConfirming({
    sendCursors: (beside) => say("moved", beside),
    // a receipt is for whoever wrote it: anybody else would check the signature and throw it away
    vouch: (author) => void (author === (reader() ?? author) && custody.vouch(author)),
  });

  // every frame of the exchange travels under the one snapshot tag, so they stay in the order
  // the exchange needs — a page ahead of the manifest that names it is a page thrown away
  const sendSnapshot = (what: string, bytes: Uint8Array) => send(KIND.snapshot, what, bytes);
  const { join, rejoin } = createSessionJoin(options, sendSnapshot, reader, errors.emit);

  const holdback = createHoldback(engine, options.gapLimit ?? 512);
  const receiveEvent = createIntake({
    crypto: options.crypto,
    errors: errors.emit,
    repage,
    holdback,
    custody,
    confirming,
    fold: foldInto(engine, errors.emit),
    ask: () => resync(),
    queued: (take) => void (queue = queue.then(take)),
  });

  const owing = createOwing({
    engine,
    gates: () => ({ ...access, encodeEnvelope, gate, peer: reader(), send, withheld }),
    offered,
    namesWhom,
    mention: confirming.progressed,
    report: errors.emit,
  });
  /** `moved`: it says how far it came, and lacks nothing it did not ask for. */
  const onCursors = (frame: CursorsFrame, moved = false, asks?: Asks): void => {
    const { from, cursors: theirs, floor, schemaVersion } = frame;
    // the far side names itself in its cursors; that is how this link learns whose it is
    farSide = from;
    const { again, answers } = offered.heard(frame, moved);
    // it asks, and may have begun again since it was last told everything
    if (answers !== undefined && out.saidInPart()) say();
    engine.acknowledge(from, theirs, now(), schemaVersion);
    const compare = answers === undefined ? undefined : () => sendDigest(answers);
    queue = queue.then(async () => {
      offered.arrived(frame);
      await (moved && !asks ? owing.arrived(frame) : owing.asked(frame, again, asks, compare));
      // still parked, said again: a peer told we hold it above our cursor never re-offers it,
      // so the cursor exchange is the only moment left to repeat the refusal to its author
      custody.repeat(from);
      missing.heard(theirs, moved);
      // below their floor, nothing above can reach us: state is the only answer (D46). The
      // proved peer where there is one, the named one otherwise — as the read gate judges
      rejoin.onCursors(reader() ?? from, theirs, floor);
    });
  };

  const onDigest = answerDigest({
    engine,
    identity,
    interest,
    scope,
    ...omitUndefined({ withheld, onDivergence: options.onDivergence }),
    queued: (run: () => void) => void (queue = queue.then(run)),
  });

  const dispatchHandlers = {
    queued: (run: () => Promise<void> | void) => void (queue = queue.then(run)),
    onCursors,
    onMoved: (frame: MovedFrame) => {
      const now = offered.moved(frame);
      // everything, whatever it lacks: as good as where it stands said whole
      if (now === undefined || frame.unknown) resync();
      else onCursors(now, frame.asks !== "all" || !namesWhom(), frame.asks);
    },
    onEvent: receiveEvent,
    onDigest: (...[there, at, digests, ahead, answers]: Parameters<FrameHandlers["onDigest"]>) => {
      onDigest(there, at, digests, ahead);
      queue = queue.then(() => repage.answered(answers));
    },
    onSnapshot: (frame: SnapshotFrame) => join.dispatch(frame),
    onWithheld: (...named: [scope: string, withheld: Ahead]) => {
      const intake = { engine, gate, from: reader(), drain: holdback.drain };
      queue = queue.then(() => takeWithheld(intake, ...named));
    },
    routing,
    control,
    ...omitUndefined({ onPresence }),
  };
  const full = createShortNames(grants, engine, offered.named);
  const read = createReader(createDispatch(dispatchHandlers), access.heard, errors.emit, full);

  const offRegistered = grants.onRegistered((grant) => {
    // our own grant widened past what our cursors describe: ask this link again, from nothing
    if (grant.device === identity.peerId && repage.stale()) resync();
  });
  const offOutbound = engine.onOutbound((event: SyncEvent) =>
    owing.own(event, (ahead) => offerEvent(event, options, reader(), send, access.beside, ahead)),
  );
  const offProgress = announceProgress(engine, confirming.progressed);

  /**
   * Queued, so the events that arrived with the digest are folded before it is answered — which
   * is what makes it the last frame of the exchange rather than merely the last one sent.
   */
  const resync = (): void => {
    offered.startOver();
    say();
    // what was under way may be lost with the link it was on
    queue = queue.then(owing.again);
  };

  /**
   * Queued behind the cursors rather than sent beside them. The cursors go out on the work
   * queue — they read the log first — so a synchronous advertisement would overtake them and
   * arrive at a peer that has not yet learned whose link this is, which drops it.
   */
  const advertise = (): void => (closed ? undefined : routing.advertise());
  const scheduleRoutes = (): void => void (queue = queue.then(advertise));

  // a link may hand over what came before it was asked for, there and then: everything a frame
  // can reach is made by now
  const offFrame = hear(link, (bytes) => (closed ? undefined : read(bytes)), [offered, missing]);

  // session open: grants first, always; then our cursors, which is how the far side learns
  // whose link this is; then our routes, which are meaningless until it does — an ad that
  // arrives before the cursors names a next hop the receiver cannot identify, and is dropped.
  options.shown?.forEach(access.knows);
  access.open();
  resync();
  scheduleRoutes();
  // a route learned on another link is one this peer may want: that is how a chain converges
  const offRoutes = routes?.onChange(scheduleRoutes) ?? (() => undefined);

  return {
    resync,
    requestSnapshot: join.request,
    ...createHandouts(identity.peerId, send),
    onError: errors.subscribe,
    flush: async () => {
      drain();
      await queue;
      // what was put off to say it once is said now
      for (const each of [confirming, missing]) each.flush();
      await queue;
      drain();
    },
    close: () => {
      // what was offered still leaves: a frame dropped here would be one no resync knows to ask
      // for, and the link is the only thing entitled to refuse it
      drain();
      closed = true;
      for (const off of [offFrame, offRegistered, offOutbound, offProgress, offRoutes]) off();
      for (const each of [offered, access, rejoin, missing, confirming]) each.close();
      // this link is gone, so every route that went through it is: the next attempt re-routes
      routing.lost();
      link.close?.();
    },
  };
}
