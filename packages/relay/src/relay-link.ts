import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { createHub, interestText } from "@syncmesh/engine";
import { Temporal } from "@syncmesh/temporal";
import { grantFrame, grantRequestFrame } from "@syncmesh/transport";

import type { LinkReport } from "./link-report.js";
import type { Redial } from "./redial.js";
import type { JoinedScope } from "./scoped.js";
import type { SessionHooks } from "./session.js";
import type { RelayDial, RelayTransportOptions } from "./transport.js";

import { createBlobChannel } from "./blob-channel.js";
import { createDurability } from "./durability.js";
import { clientVersions, RELAY_PROTOCOL_VERSIONS, joinCore, joinFrame } from "./frames.js";
import { createHeard } from "./heard.js";
import { createLinkReady } from "./link-ready.js";
import * as said from "./link-reasons.js";
import { createLinkReport } from "./link-report.js";
import { createLinkSeal, openedDial, type LinkSeal } from "./link-seal.js";
import { createLiveness } from "./liveness.js";
import { createPresenceHold } from "./presence-hold.js";
import { proveJoin } from "./proof.js";
import { ACCESS_ENDED, recoverDenied } from "./recovery.js";
import { relayRedial, sendRaw } from "./redial.js";
import { refusalsOver } from "./refused.js";
import { createRetained } from "./retained.js";
import { entitledScope, joinPosition } from "./scoped.js";
import { wireSession } from "./session.js";
import { createVisibility } from "./visibility.js";

/**
 * One device's link to a relay, its state declared in one place: the live socket, the liveness
 * deadline, the peers heard through it, and the two promises the transport answers with.
 *
 * Private to this package (D29): {@link relayTransport} hands the mesh a literal that delegates
 * here, never this instance, so a wrapper that spreads the transport keeps every member.
 */
export class RelayLink {
  readonly name: string;
  readonly status = createHub<boolean>();
  readonly blobChannel = createBlobChannel((frame) => this.sendSafe(frame));
  /** This device's presence, held per slot while the socket's own buffer is behind (D16). */
  readonly presence = createPresenceHold(this.sendSafe.bind(this), () => this.live);
  // the mesh's clock where there is one, so a link event and the fold beside it agree — the same
  // rule `createFrameTransport` follows, and the reason `ctx` is read per call rather than captured
  readonly report: LinkReport;

  private readonly options: RelayTransportOptions;
  private versions: readonly number[];
  private readonly redial: Redial;
  private ctx: TransportContext | undefined;
  private live: RelayDial | undefined;
  private stopped = false;
  private fatal = false;
  /** This join asked from nothing because the interest outgrew what our cursors describe (D23). */
  private repaging = false;
  /** What the last join on this session may be served (D23, D40). */
  private joined: JoinedScope = { sent: undefined, entitled: undefined };
  /**
   * The room admits this device under a different entitlement than its cursors were earned under
   * (D24), so the next join asks from nothing — held until a catch-up has completed, so a socket
   * lost mid-repair repairs again rather than resuming from the cursors that needed it.
   */
  private reentitled = false;
  /** Where this device has been told the room's log runs, and in which lineage (RFC-0020 §3.2). */
  readonly visibility = createVisibility();
  /** What a room whose log outlives it has said it holds, in the lineage it said it under (D42). */
  readonly durability = createDurability();
  private online = false;
  /**
   * This session's sealing: the sealed link (D36) from the room's hello on, or the room's challenge
   * (D33) when it challenges instead. A join is sent once either has arrived, never before.
   */
  private readonly sealing: LinkSeal;
  private readonly liveness = createLiveness(() => this.hangUp(said.MUTE));
  private unsubscribe: Unsubscribe[] = [];
  /** Whether the relay has said hello, and whether a catch-up has reached its last page. */
  private readonly readiness = createLinkReady();
  /** Whether the last page really arrived on the session that stands: what no deadline answers. */
  readonly lastPage = this.readiness.page;
  /** Peers whose traffic has come through this relay: what `Transport.delivers` answers from. */
  private readonly heard = createHeard();
  /** What the last re-page from nothing refused, across sessions (D45); held from `start`. */
  private refusals: ReturnType<typeof refusalsOver> | undefined;
  /** Holding off a room that refused this device with `retention` (gaps U30). */
  private readonly retained: ReturnType<typeof createRetained>;

  constructor(options: RelayTransportOptions) {
    this.options = options;
    this.name = options.name ?? "relay";
    this.versions = options.versions ?? RELAY_PROTOCOL_VERSIONS;
    this.report = createLinkReport(this.name, () => this.ctx?.now?.() ?? Temporal.Now.instant());
    this.retained = createRetained(this.name, this.report, options.interest, (when) =>
      when === "now" ? this.wake() : when === "later" ? this.redial.again() : this.redial.refused(),
    );
    this.redial = relayRedial(
      options,
      () => this.stopped || this.fatal,
      (dialed) => this.session(dialed),
      this.report,
    );
    this.sealing = createLinkSeal({
      versions: this.versions,
      relayKey: options.relayKey,
      hooks: {
        refused: (why) => this.refused(why),
        hangUp: (why) => this.hangUp(why),
        sendHello: (hello) => this.sendRaw(hello),
        join: () => this.join(),
      },
    });
  }

  /** Seals and sends one frame; `false` when it did not leave. */
  private sendSafe(frame: Uint8Array): boolean {
    const out = this.sealing.seal(frame);
    if (out === undefined) {
      // on a sealed link nothing leaves in the clear: what was asked for before the handshake is
      // said to have been dropped, and the join after the handshake re-requests what it covered
      this.report.dropped(said.UNSECURED);
      return false;
    }
    return this.sendRaw(out);
  }

  /** Bytes onto the socket as they are; `false` when they did not leave, or there is no socket. */
  private sendRaw(out: Uint8Array): boolean {
    return sendRaw(this.live, out, this.report);
  }

  /** Ends the session for a reason of ours, so the close that follows can say what it was. */
  private hangUp(why: string): void {
    this.report.closing(why);
    this.live?.close();
  }

  /**
   * Joins the room. On a sealed link (D36) the join is sent once the handshake is done and proves
   * nothing itself: the hello already proved this key, and the room holds the join to that name.
   * On a challenging room (D33) it signs the challenge, and nothing is sent before that challenge
   * has arrived: a join a room cannot verify is one it refuses, and sending it anyway would only
   * earn a hang-up. A re-join on the same socket — the holdback's `rejoin` — goes the same way
   * over its new cursors.
   */
  join(): void {
    const joinable = this.ctx === undefined ? undefined : this.sealing.joinable();
    if (this.ctx === undefined || joinable === undefined) return;
    const { nonce } = joinable;
    const { identity, grants } = this.ctx;
    const wanted = this.options.interest;
    const { cursors, repaging } = joinPosition(this.ctx, wanted, this.reentitled);
    this.repaging = repaging;
    this.joined = { sent: wanted, entitled: entitledScope(this.ctx, this.options.interest) };
    const core = joinCore(this.versions, identity.peerId, cursors, wanted);
    const proof = nonce === undefined ? undefined : proveJoin(identity, nonce, core);
    this.sendSafe(joinFrame(this.versions, identity.peerId, cursors, wanted, proof));
    this.visibility.sayHeard(repaging, (frame) => this.sendSafe(frame));
    for (const wire of grants.allWires()) this.sendSafe(grantFrame(wire));
    // behind the join and its grants, so a blob request is answered under the seat they make
    this.blobChannel.seated();
  }

  /**
   * The relay refused this build's protocol, in one of its voices: a typed `version` error, a
   * first frame this build was told not to answer, or a hello from a key this device was told not
   * to trust. Permanent — no reconnect loop against it.
   */
  private refused(why = said.REFUSED): void {
    this.report.refused(why);
    this.fatal = true;
    this.hangUp(why);
  }

  /**
   * Peers still claimed, with the ones that have gone quiet dropped on the way past.
   *
   * **Nothing is claimed while this source is down**, and that guard is load-bearing now rather
   * than tidy. A claim ranks above a medium that merely says nothing, so a relay that went on
   * claiming a room it could no longer reach would *take* frames from the radio sitting next to the
   * device — the exact failure this whole scheme was built to stop, reintroduced by the fix for it.
   *
   * What remains is the window where this socket is dead and nothing has noticed: a relay's silent
   * death is only detected at 2.5× the keepalive it announced, and until then `online` is still
   * true. That floor belongs to the relay protocol rather than to routing, and it is the honest
   * limit of what this can promise.
   *
   * `stopped` as well as `online`, because a transport taken out of the mesh keeps whatever it last
   * believed: `online` only turns over when a socket *closes*, and a stopped source never gets one.
   *
   * Deliberately **not** `reaches`: this medium holds one link, and `churn` counts `reaches`
   * against `maxLinks` before hanging something up. A relay answering "forty" there would be
   * asked to close links it never had. See `Transport.delivers`.
   */
  delivers(): ReadonlySet<PeerId> {
    return this.online && !this.stopped ? this.heard.current() : new Set();
  }

  private session(dialed: RelayDial): void {
    if (this.ctx === undefined || this.refusals === undefined) return;
    this.live = dialed;
    this.liveness.forget();
    this.sealing.reset();
    const hooks: SessionHooks = {
      sendSafe: (frame) => this.sendSafe(frame),
      rearm: this.liveness.rearm,
      rejoin: () => this.join(),
      joined: () => this.joined,
      holds: this.options.holds,
      refusals: this.refusals.session(),
      regranted: () =>
        this.ctx !== undefined &&
        interestText(entitledScope(this.ctx, this.options.interest)) !==
          interestText(this.joined.entitled),
      onChallenge: (nonce) => {
        if (!this.versions.includes(2)) return this.refused();
        this.sealing.challenged(nonce);
        this.join();
      },
      answering: this.durability.answering,
      onHello: ({ keepaliveMs: announcedMs, epoch, durable, cursors, answers }) => {
        this.visibility.lineage(epoch);
        this.durability.hello(epoch, durable, cursors, answers);
        const relay = this.sealing.relay();
        if (relay !== undefined) this.ctx?.onLineage?.(relay, epoch, cursors);
        this.report.proven();
        this.liveness.announce(Temporal.Duration.from({ milliseconds: announcedMs }));
        this.redial.settled();
        this.online = true;
        this.status.emit(true);
        this.readiness.hello();
      },
      onRefused: (code, _floor, spoken) => {
        if (code !== "version") return;
        // every version the room speaks is past this build's: only an update helps (15.0 part 1)
        if (said.outdated(this.versions, spoken)) this.report.outdated(said.OUTDATED);
        else this.report.refused(said.REFUSED);
        this.fatal = true;
      },
      onDropped: this.report.dropped,
      onBlobAnswer: this.blobChannel.answer,
      onBlobSettled: this.blobChannel.settle,
      onPeerHeard: this.heard.note,
      onCaughtUp: () => {
        this.repaging = false;
        this.reentitled = false;
        this.readiness.lastPage();
      },
      onPosition: (offset) => this.visibility.reached(offset),
      onAck: (id) => this.durability.acked(id),
      onReentitled: () => {
        this.reentitled = true;
        this.hangUp(said.REENTITLED);
      },
    };
    // what a scoped coverage on the last page has to match before this device adopts it
    Object.assign(hooks, { repaging: () => this.repaging });
    const offs = wireSession(
      this.ctx,
      openedDial(dialed, this.sealing, () => this.ctx?.identity),
      this.retained.hooks(hooks, this.ctx, () => this.reentitled),
    );
    const offClose = dialed.onClose((reason) => {
      this.readiness.ended(); // before the close is said: whoever hears it reads no last page here
      const denied = reason === ACCESS_ENDED;
      if (denied) {
        this.fatal = true;
        this.redial.cancel();
        this.report.refused(ACCESS_ENDED);
      }
      this.report.closed();
      this.liveness.clear();
      this.blobChannel.unseated();
      for (const off of this.unsubscribe) off();
      this.unsubscribe = [];
      this.live = undefined;
      if (this.online) {
        this.online = false;
        this.status.emit(false);
      }
      if (denied && this.options.recovery && this.ctx)
        void recoverDenied(this.ctx, this.options.recovery);
      if (this.stopped || this.fatal) return;
      this.readiness.rearmLastPage();
      if (!this.retained.holding()) this.redial.again();
    });
    this.unsubscribe = [...offs, offClose];
    // no join here: the room speaks first, and its hello or its challenge is what gets answered
  }

  /**
   * Drop whatever we are holding and dial again immediately.
   *
   * Called when something outside knows the network moved — see `Transport.wake`. Hanging up
   * first matters: after a Wi-Fi drop the old socket is usually *not* closed, merely orphaned, so
   * dialling without ending it would leave two sessions and let the stale one keep claiming the
   * keepalive deadline. `settled()` resets the backoff, because a network that just came back
   * should not be made to wait out a delay earned while it was gone.
   */
  wake(): void {
    if (this.stopped || this.fatal) return;
    this.retained.release(); // one dial: a room still above this device refuses it again
    this.redial.cancel();
    this.redial.settled();
    if (this.live === undefined) this.redial.attempt();
    else this.hangUp("the network changed, so this link is being re-established");
  }

  requestGrant(invite?: string): void {
    if (this.ctx !== undefined) this.sendSafe(grantRequestFrame(this.ctx.identity.peerId, invite));
  }

  start(context: TransportContext): Promise<void> {
    const selected = clientVersions(this.options.versions, context.requiresSealedEvents);
    if (selected.isErr()) return Promise.reject(selected.error);
    this.versions = selected.value;
    this.ctx = context;
    this.stopped = false;
    this.refusals ??= refusalsOver(context, this.report.dropped);
    const force = Temporal.Duration.from({ milliseconds: this.options.forceReadyAfter ?? 1000 });
    this.readiness.arm(force);
    this.redial.attempt();
    return Promise.resolve();
  }

  readonly whenReady = (): Promise<void> => this.readiness.whenReady();

  /**
   * The last page, or the deadline — **not** the hello.
   *
   * This used to race the catch-up against `ready`, and `ready` resolves the moment the relay
   * says hello. A hello is the *start* of a first pass, so the answer came back before a single
   * page had landed and `mesh.settled()` meant "the socket opened". Measured: a second install
   * joining a seeded room read its own empty database, decided the workspace needed seeding and
   * authored a duplicate of it — which converged, because that seed is deterministic, and left
   * a log with two authors for every row.
   *
   * The deadline is still there and still does the job it was put there for: a relay that never
   * speaks force-resolves at `forceReadyAfter`, so a source that cannot answer is never the one
   * that wedges the mesh. What it no longer does is answer on behalf of one that is mid-sentence.
   */
  caughtUp(): Promise<void> {
    return this.readiness.caughtUp();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.readiness.ended();
    this.retained.stop();
    this.redial.cancel();
    this.liveness.clear();
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.live?.close();
    this.live = undefined;
    this.blobChannel.unseated();
    await this.refusals?.stop();
    this.refusals = undefined;
  }
}
