import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import { createHub } from "@syncmesh/engine";
import { Result, omitUndefined } from "@syncmesh/result";

import type { Bridge } from "./bridge.js";
import type { LinkHealth, LinkHealthDeps } from "./link-health.js";
import type { FrameLink } from "./link.js";
import type { LinkRanking } from "./ranking.js";
import type { RouteCandidate, RouteProfile } from "./route-scorer.js";

import { fileFrame, readFileFrame } from "./file-frame.js";
import { frameClass, KIND } from "./frame-parts.js";
import { arrivedFrame, createLinkHealth, deadFrame, upFrame } from "./link-health.js";
import { createUse } from "./link-use.js";
import { ORDINARY_LINK, pickRoutes } from "./route-scorer.js";
import { createSilence } from "./silence.js";

/**
 * One session per peer, not one per link (book ch. 16).
 *
 * A phone in the same room as a laptop may reach it over BLE, over the access point and over
 * peer-to-peer Wi-Fi at the same moment. Three links used to mean three bridges: three sets of
 * cursors for one conversation, the same event sent three times, and three seats at a door that
 * was counting peers. One session means one conversation, carried by whichever link suits the
 * frame in hand.
 *
 * **Mid-transfer resume falls out of this rather than being built.** Progress is cursor state,
 * and the cursors belong to the session — so a link that dies during a snapshot is a link, not a
 * transfer: the next frame goes down another one and the exchange continues from where it was.
 *
 * Nothing here orders frames or dedupes them, because the bridge already does both: the gap rule
 * holds an event that arrived early and inbound dedup drops one that arrived twice. Two links
 * interleaving is the same problem as one link reordering, which was always solved.
 */

/** One live link to the peer, and what its medium says about itself. */
export interface SessionLink {
  /** The transport's name — the tie-break when two links score the same, so a run is repeatable. */
  readonly id: string;
  readonly link: FrameLink;
  /** Read per frame rather than captured: a radio renegotiates its bandwidth and a dormant one wakes. */
  readonly route?: () => RouteProfile;
  /** Hears that the medium sees this link getting weak, before anything on it is lost. */
  readonly onWeak?: (listener: () => void) => Unsubscribe;
  /** Hears that part of a frame came in or was taken before the whole of it ({@link FrameLink.onBusy}). */
  readonly onBusy?: (listener: () => void) => Unsubscribe;
  /** Nothing comes back on it any more: the medium lets go of it, and may find the peer again. */
  readonly onGone?: () => void;
  /** The access records the two ends showed each other when the link was proven. */
  readonly shown?: readonly Uint8Array[];
  /** What the peer said it can read (`bundle.ts`); asked for each time something leaves. */
  readonly reads?: () => number;
  /** How long it may be quiet before it is asked; the usual, but in a test. */
  readonly quietMs?: number | undefined;
}

export interface PeerSession {
  readonly peer: PeerId;
  /** The one bridge for this peer, whichever link its frames go down. */
  readonly bridge: Bridge;
  /** Sends one message about a file's bytes, over the same links; answers whether it left. */
  readonly sendFile: (wire: Uint8Array) => boolean;
  /** What the fastest link to this peer carries, in bits a second. */
  readonly bandwidth: () => number;
  /** The transports currently carrying this peer, for `$status` and for a person reading a log. */
  readonly carriers: () => readonly string[];
  /** Asks this peer to switch one of its radios on, and hands it what it needs to join. */
  readonly raise: (name: string, invitation?: Uint8Array) => boolean;
  readonly close: () => void;
}

export interface PeerSessions {
  /**
   * Adds a proven link to this peer's session, building the session on the first one. `build`
   * makes the bridge over the multiplexed link, and is only called once per peer — whichever
   * transport gets there first supplies it, and they all supply the same thing.
   *
   * Returns the leave: a link that ends calls it, and the session closes with the last one.
   */
  readonly join: (
    peer: PeerId,
    member: SessionLink,
    build: (link: FrameLink) => Bridge,
  ) => Unsubscribe;
  readonly get: (peer: PeerId) => PeerSession | undefined;
  readonly peers: () => readonly PeerId[];
  /** The peers whose link over this medium does not answer, or too late to be of use. */
  readonly silent: (link: string) => ReadonlySet<PeerId>;
  /** Everything every session has taken in is folded. */
  readonly flush: () => Promise<void>;
  readonly closeAll: () => void;
}

/** Hears what goes over which link, for whoever counts it. */
export interface SessionWatch {
  /** A frame left; one that only measures a link, or keeps it, is `measuring`. */
  readonly sent: (peer: PeerId, link: string, bytes: number, measuring: boolean) => void;
}

export interface PeerSessionOptions {
  /**
   * How this device ranks the links it has to one neighbour. Default `"measured"`; `"fixed"` is
   * what syncmesh did before, kept so that the two can be compared.
   */
  readonly ranking?: LinkRanking | undefined;
  readonly watch?: SessionWatch | undefined;
  /** Told when a link is of no use any more, or is again, whatever other links there are. */
  readonly onSilent?: (() => void) | undefined;
}

/** Two links that take about as long do not take turns: this many milliseconds make a difference. */
const HOLD_MS = 50;
const sooner = (health: LinkHealth | undefined, by: number): number | undefined => {
  const arrives = health?.arrives();
  return arrives === undefined ? undefined : Math.max(0, arrives - by);
};

/** What the scorer needs to know about one member, assembled per frame. */
const candidateFor = (
  member: SessionLink,
  peer: PeerId,
  health?: LinkHealth,
  /** It is the one that is used, and is left for one that is better by {@link HOLD_MS}. */
  isUsed = false,
): RouteCandidate => ({
  id: member.id,
  online: health?.lost() !== true && member.route?.().suspended !== true,
  ...(member.route?.() ?? ORDINARY_LINK),
  ...omitUndefined({
    bandwidthBps: health?.bandwidth(),
    arrivesMs: sooner(health, isUsed ? HOLD_MS : 0),
  }),
  reaches: new Set([peer]),
});

/** One peer's session, its live links, and the hub they all feed. */
interface Held {
  readonly session: PeerSession;
  readonly members: Map<SessionLink, Unsubscribe>;
  readonly frames: ReturnType<typeof createHub<Uint8Array>>;
  /** Told when any of its links is at work on a part of a frame. */
  readonly busy: ReturnType<typeof createHub<void>>;
  readonly health: Map<SessionLink, LinkHealth>;
}

/** What the fastest of a peer's links carries, of the ones that are of use; 0 where none is. */
const fastest = (peer: PeerId, { health, members }: Pick<Held, "health" | "members">): number =>
  Math.max(
    0,
    ...[...members.keys()]
      .filter((member) => health.get(member)?.use() !== "none")
      .map((member) => candidateFor(member, peer, health.get(member)))
      .filter(({ online }) => online)
      .map(({ bandwidthBps }) => bandwidthBps),
  );

/**
 * Whether a peer has a link over another medium that is known to be of use. Only then is sending again
 * what is under way worth it: two links over one medium get slow together, and what was sent again
 * each time one of them did waited behind itself.
 */
const hasBetter = ({ health }: Pick<Held, "health">, than: SessionLink): boolean =>
  [...health].some(([other, state]) => other.id !== than.id && state.use() === "some");

/**
 * Says over each link of a peer that works that another one, by name, does not: the far side is
 * still sending into that one, and would for as long as it takes to notice alone. Whether there was
 * a link to say it over.
 */
const saysDead = ({ members, health }: Pick<Held, "health" | "members">, name: string): boolean => {
  const working = [...members.keys()].filter((each) => health.get(each)?.lost() === false);
  for (const each of working) Result.try(() => each.link.send(deadFrame(name)));
  return working.length > 0;
};

/**
 * @param onFile Hears each message a proven peer sends about a file's bytes, which is the files
 *   layer's and no part of the sync session beside it.
 */
export function createPeerSessions(
  onFile?: (peer: PeerId, wire: Uint8Array) => void,
  /** Told when a link stopped answering while the peer has others: what was on it has to go again. */
  onLost?: (peer: PeerId) => void,
  /** A peer asked for one of this device's radios, by name. */
  onRaise?: (peer: PeerId, name: string, invitation?: Uint8Array) => void,
  { ranking = "measured", watch, onSilent }: PeerSessionOptions = {},
): PeerSessions {
  const sessions = new Map<PeerId, Held>();
  const uses = createUse(sessions);

  const open = (peer: PeerId, build: (link: FrameLink) => Bridge): Held => {
    const members = new Map<SessionLink, Unsubscribe>();
    const frames = createHub<Uint8Array>();
    const busy = createHub<void>();
    const health = new Map<SessionLink, LinkHealth>();
    let using: SessionLink | undefined;

    /**
     * The link this frame goes down, chosen for this frame.
     *
     * The class is read off the wire rather than decoded, which is what keeps presence off a
     * sleeping radio and a snapshot page off a slow one without this file knowing what either
     * is. A frame whose class we cannot read is scored as an event: the ordinary case, and the
     * one that is never refused.
     */
    const put = (frame: Uint8Array, slot?: string): void => {
      const live = [...members.keys()];
      if (live.length === 0)
        throw new Error(`no link to ${peer.slice(0, 8)} — the frame did not leave`);
      const message = {
        cls: frameClass(frame) ?? KIND.event,
        bytes: frame.length,
        to: peer,
      };
      const best = pickRoutes(
        live.map((each) => candidateFor(each, peer, health.get(each), each === using)),
        message,
      );
      const order = best
        .map((candidate) => live.find((member) => member.id === candidate.id))
        .filter((member): member is SessionLink => member !== undefined);
      // every link, in the scorer's order, before giving up: a frame nobody sends is
      // divergence, and a link that threw is one this session is about to lose anyway
      let failure: unknown;
      // only a link in use is measured, so a better one would never be noticed: one big frame now
      // and then goes down a link nobody knows the speed of
      const trying =
        live.length > 1
          ? live.filter((member) => health.get(member)?.untried(frame.length) === true).slice(0, 1)
          : [];
      for (const member of new Set([...trying, ...order, ...live])) {
        try {
          const { sendLatest } = member.link;
          if (slot !== undefined && sendLatest !== undefined) sendLatest(slot, frame);
          else member.link.send(frame);
          health.get(member)?.sent(frame);
          using = member;
          watch?.sent(peer, member.id, frame.length, false);
          return;
        } catch (cause) {
          failure = cause;
        }
      }
      throw failure ?? new Error(`no link to ${peer.slice(0, 8)} would carry the frame`);
    };
    /** Always slotted: the links under it change, and each one decides whether it keeps a slot. */
    const mux: FrameLink = {
      send: (frame) => put(frame),
      sendLatest: (slot, frame) => put(frame, slot),
      onFrame: (cb) => frames.subscribe(cb),
      onBusy: (cb) => busy.subscribe(cb),
      close: () => {
        for (const member of members.keys()) member.link.close?.();
      },
    };

    const bridge = build(mux);
    if (onFile !== undefined)
      frames.subscribe((frame) => {
        const wire = readFileFrame(frame);
        if (wire !== undefined) onFile(peer, wire);
      });
    const session: PeerSession = {
      peer,
      bridge,
      carriers: () => [...members.keys()].map((member) => member.id),
      raise: (name, invitation) => Result.try(() => put(upFrame(name, invitation))).isOk(),
      sendFile: (wire) => Result.try(() => put(fileFrame(wire))).isOk(),
      bandwidth: () => fastest(peer, { health, members }),
      close: () => {
        for (const off of members.values()) off();
        for (const each of health.values()) each.close();
        members.clear();
        bridge.close();
        sessions.delete(peer);
      },
    };
    const held = { session, members, frames, busy, health } satisfies Held;
    sessions.set(peer, held);
    return held;
  };

  return {
    join: (peer, member, build) => {
      const held = sessions.get(peer) ?? open(peer, build);
      // one hub for every link: which one a frame arrived on is not a fact the bridge needs
      const tell = (frame: Uint8Array): void => {
        member.link.send(frame);
        watch?.sent(peer, member.id, frame.length, true);
      };
      const told = {
        send: tell,
        said: () => (member.route?.() ?? ORDINARY_LINK).bandwidthBps,
        delay: member.route?.().delayMs,
        hasRival: () => held.members.size > 1,
        knows: () => [...held.health.values()].some(({ answered }) => answered()),
        onUse: () => {
          // too slow to wait for: what is under way on it is asked for again, over another one
          if (uses.seen(member.id, health) && hasBetter(held, member)) held.session.bridge.resync();
          onSilent?.();
        },
        onLost: () => {
          if (!saysDead(held, member.id)) return;
          held.session.bridge.resync();
          onLost?.(peer);
        },
        quietMs: member.quietMs,
        onGone: () => member.onGone?.(),
        onMissed: () => held.session.bridge.resync(),
        onUp: (name, invitation) => onRaise?.(peer, name, invitation),
        onDead: (name) => {
          for (const [each, state] of held.health) if (each.id === name) state.distrust();
        },
      } satisfies LinkHealthDeps;
      const health =
        ranking === "measured"
          ? createLinkHealth(told)
          : createSilence(told, (about) => void Result.try(() => tell(arrivedFrame(about))));
      const off = member.link.onFrame((frame) => {
        if (!health.heard(frame)) held.frames.emit(frame);
      });
      held.members.set(member, off);
      held.health.set(member, health);
      const { onWeak, onBusy } = member;
      const offs = [onWeak?.(health.check), onBusy?.(health.busy), onBusy?.(held.busy.emit)];
      return () => {
        const leaving = held.members.get(member);
        if (leaving === undefined) return;
        leaving();
        for (const each of offs) each?.();
        health.close();
        held.health.delete(member);
        held.members.delete(member);
        // the last link out ends the conversation; the next one rebuilds it from the cursors,
        // which is the same recovery a single link's reconnect has always used
        if (held.members.size === 0) held.session.close();
        // what was under way on this one goes again over the others
        else held.session.bridge.resync();
      };
    },
    get: (peer) => sessions.get(peer)?.session,
    peers: () => [...sessions.keys()],
    silent: uses.none,
    flush: async () => {
      await Promise.all([...sessions.values()].map((held) => held.session.bridge.flush()));
    },
    closeAll: () => {
      // deleting the current entry while iterating a Map is defined, and `close` does exactly that
      for (const held of sessions.values()) held.session.close();
    },
  };
}
