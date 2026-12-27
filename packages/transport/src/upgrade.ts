import type { PeerId } from "@syncmesh/kernel";
import type { GrantRegistry, Identity } from "@syncmesh/wire";

import { Result, omitUndefined } from "@syncmesh/result";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { sliceGrant } from "@syncmesh/wire";

import type { Bridge, BridgeOptions } from "./bridge.js";
import type { ByteStream } from "./framing.js";
import type { AdmissionAsk } from "./gate.js";
import type { FrameLink } from "./link.js";
import type { SessionLink } from "./peer-session.js";

import { decodeFrame, grantFrame, grantRequestFrame } from "./frame.js";
import { framed } from "./framing.js";
import { secureLink } from "./session.js";
import { createVersionGate, type VersionGate, type VersionMismatch } from "./version-gate.js";

/**
 * Everything that happens between "the medium handed me a channel" and "the bridge is talking
 * over it": frame boundaries, the session handshake, the door, and the attach.
 *
 * It is one seam and not four steps in each adapter because **the adapters were each doing all
 * four, and the only thing making every link encrypted was that the same three lines had been
 * written out four times.** A transport's job is to produce a channel to a peer; whether that
 * channel is safe to carry a mesh over is not a fact about the medium, and an adapter that could
 * forget it is an adapter that eventually will.
 *
 * The shape is libp2p's `Upgrader`, which a transport cannot bypass for the same reason: there,
 * `dial` returns a raw `MultiaddrConnection` and the framework turns it into a `Connection`.
 *
 * **Two ways in, because there are two kinds of medium.** A socket and a Wi-Fi data path hand
 * over bytes, and the length prefix puts boundaries back. A radio that fragments below this line
 * hands over whole frames already, and framing them again would be paying twice.
 */

/** What a medium says of one link, as it is now. */
export type LinkSays = Pick<
  SessionLink,
  "route" | "onWeak" | "onBusy" | "onGone" | "quietMs" | "reads" | "shown"
>;

export interface Upgraded {
  /** Who the handshake proved is there; `undefined` until it has, and after a refusal. */
  readonly peer: () => PeerId | undefined;
  /** Ends the link; `why` is what a person reads of it in the log. */
  readonly close: (why?: string) => void;
}

export interface UpgradeOptions {
  /**
   * Who the medium's announcement said would be there.
   *
   * A claim and never a fact — a BLE hint is a lossy prefix, a LAN announcement is a datagram
   * anyone can send, and service information is whatever a peer chose to publish. It is used for
   * two things only: the cheap refusal before a dial is spent, and a readable log line.
   */
  readonly claimed?: PeerId;
  /** The handshake proved who is there. What an adapter's `reaches()` is built from. */
  readonly onProven?: (peer: PeerId) => void;
  /**
   * The same peer handshook again over this link and the new session replaced the old one — see
   * `secureLink`. Nothing for an adapter to do: the peer, the link and the bridge are the ones it
   * already has. Worth hearing, because it is the only evidence anywhere that the far side's half
   * of a link died with nothing reporting it.
   */
  readonly onSuperseded?: (peer: PeerId) => void;
  /** This link is over — a failed handshake, a closed door, or the medium going away. */
  readonly onClosed?: (why: string) => void;
  /**
   * The door refused this peer, after the handshake named it.
   *
   * Separate from {@link onClosed} because it is the one ending worth **remembering**. A medium
   * that forgets it pays the whole cost again on the peer's next announcement — and a stranger
   * in a lobby announces every second or two, for as long as it is there. One refused connection
   * is the price of not knowing; a thousand is a bug.
   */
  readonly onRefused?: (peer: PeerId) => void;
  /**
   * The peer speaks a protocol version past this build's (plan/api-redesign.md, 15.0 part 1), and
   * the door would have admitted it: this device needs an update before the two can sync.
   * {@link onRefused} and {@link onClosed} follow.
   */
  readonly onOutdated?: (peer: PeerId, theirs: number) => void;
  /** What the medium says of this one link, where it can tell them apart. */
  readonly says?: LinkSays;
  /** A per-link frame cap, where the medium wants one tighter than the default. */
  readonly maxFrameBytes?: number;
}

export interface Upgrader {
  /** A medium that streams bytes: a socket, a Wi-Fi Aware data path, an AWDL link. */
  readonly bytes: (stream: ByteStream, options?: UpgradeOptions) => Upgraded;
  /** A medium that already delivers whole frames, because it fragments below this line. */
  readonly frames: (link: FrameLink, options?: UpgradeOptions) => Upgraded;
}

export interface UpgraderDeps {
  readonly identity: Identity;
  /** The transport's name, for the door's ask and for a log a person reads. */
  readonly transport: string;
  readonly attach: (link: FrameLink, peer: PeerId, says?: LinkSays) => Bridge;
  /** The door, asked once the handshake has named the peer (book ch. 14). */
  readonly admits?: (ask: AdmissionAsk) => Promise<boolean>;
  /**
   * This device's grants: its own is presented to every peer the moment the handshake proves
   * it, and a peer's presented grant is registered before the door is asked a second time. See
   * {@link PRESENTATION_WAIT}.
   */
  readonly grants?: Pick<GrantRegistry, "register" | "wire" | "get">;
  /**
   * What this device asks to be let in with, while it wants to be. Said first on a proven link, so
   * a door that will refuse it has heard who is outside.
   */
  readonly asks?: (() => string | undefined) | undefined;
  /** Told of a peer this door refused that asked to be let in. Untrusted by definition. */
  readonly onGrantRequest?: BridgeOptions["onGrantRequest"];
  readonly onDropped?: (why: string) => void;
  /** The protocol version this build says it speaks. Default `PROTOCOL_VERSION`. */
  readonly version?: number;
}

/**
 * How long a door that refused a peer waits for it to present its own grant before the link
 * closes.
 *
 * **A grant reaches a device only over a link its door admitted, so a door that has never heard
 * of a peer could never hear of it from that peer.** Grants travel first in every session, but
 * only once the bridge is attached, which is after the door said yes. A device granted mid-run
 * whose only neighbours are radio-only devices that do not hold its grant was refused by each of
 * them, every time, for good — nothing else in reach could introduce it (chaos soak, `--grants
 * fault`, seed 9). So each end sends its own grant, sealed, as the first frame of a proven link,
 * and a door that refused looks at what arrived before deciding: a grant for the proven peer that
 * verifies under this device's issuer is registered, and the door is asked again. A grant is
 * self-authenticating, so taking one from a peer the door has not admitted trusts nothing the
 * door would not; a stranger's grant does not verify and is refused at once.
 */
export const PRESENTATION_WAIT = Temporal.Duration.from({ seconds: 1 });
/**
 * How long a link stays after its peer was refused, beside what a grant takes on it. What this device
 * presented may still be under way, and says why where the key that signs access was replaced. A radio
 * drops what is under way when it hangs up.
 */
const PARTING = Temporal.Duration.from({ milliseconds: 100 });
/** What a grant and the hellos before it come to, generously. */
const GRANT_BYTES = 4096;

/**
 * A link that holds what arrives until somebody is listening, then hands it over in order.
 *
 * The gap it covers is real and small: the peer is proved, the door has not answered yet, and
 * the far side — whose own handshake finished a moment earlier — is already sending its grants
 * and cursors. Dropping those is not fatal, because the bridge re-exchanges on attach, but it
 * costs a round trip on every link for no reason, and "not fatal" is a poor thing to build on.
 */
const heldUntilRead = (
  link: FrameLink,
  held: (frame: Uint8Array) => void,
): FrameLink & { readonly held: () => readonly Uint8Array[] } => {
  const waiting: Uint8Array[] = [];
  let sink: ((frame: Uint8Array) => void) | undefined;
  const off = link.onFrame((frame) => {
    if (sink !== undefined) return sink(frame);
    waiting.push(frame);
    held(frame);
  });
  const buffered = {
    held: (): readonly Uint8Array[] => [...waiting],
    send: (frame: Uint8Array) => link.send(frame),
    onFrame: (cb: (frame: Uint8Array) => void) => {
      sink = cb;
      const read = waiting.splice(0);
      for (const frame of read) cb(frame);
      return () => (sink = undefined);
    },
    close: () => {
      off();
      link.close?.();
    },
  };
  const { sendLatest } = link;
  if (sendLatest !== undefined) Object.assign(buffered, { sendLatest });
  return buffered;
};

/** The access records among frames that came in before anybody read them. */
const grantsIn = (frames: readonly Uint8Array[]): readonly Uint8Array[] =>
  frames.flatMap((frame) => {
    const said = decodeFrame(frame).unwrapOr(undefined);
    return said?.kind === "grant" ? [said.wire] : [];
  });

export function createUpgrader(deps: UpgraderDeps): Upgrader {
  const upgrade = (link: FrameLink, options: UpgradeOptions): Upgraded => {
    const who = options.claimed?.slice(0, 8) ?? "an inbound peer";
    let peer: PeerId | undefined;
    let bridge: Bridge | undefined;
    let closed = false;

    /**
     * Declared before {@link close} and assigned after, because the handshake can fail *during*
     * construction.
     *
     * `secureLink` sends its hello before it returns (`session.ts`), so a link that is already
     * dead — a socket closed between dial and upgrade, a radio switched off mid-handshake — takes
     * the `onFailed` path, which calls `close`, which reached `session` while its `const` was
     * still in the temporal dead zone: `ReferenceError: Cannot access 'session' before
     * initialization`, thrown out of a failure handler and replacing the real reason with a crash.
     *
     * `undefined` here is therefore a real state and not a formality: it means the session never
     * got far enough to have anything to close.
     */
    let session: ReturnType<typeof secureLink> | undefined;
    /** The version exchange on that session; `undefined` for as long as the session is. */
    let gate: VersionGate | undefined;

    const close = (why: string): void => {
      if (closed) return;
      closed = true;
      peer = undefined;
      bridge?.close();
      gate?.close();
      session?.close?.();
      options.onClosed?.(why);
    };

    session = secureLink(link, {
      identity: deps.identity,
      ...omitUndefined({
        onDropped: deps.onDropped,
        /**
         * Reported, and nothing more. The door was asked about this peer when the link first
         * proved it and the bridge is still the bridge for that conversation — attaching a second
         * one here would put two sessions on one link, and asking the door again would be asking
         * it to answer twice about a device that never left.
         */
        onSuperseded: (again: PeerId) => {
          // the far side started over, and its new session waits to hear our version as its first did
          gate?.announce();
          // and its door, which stands before a new session, hears once more who we are
          present();
          options.onSuperseded?.(again);
        },
      }),
      /**
       * The peer signed for its id, so this link now reaches it — and only now is it attachable
       * under a name. Attaching before this would hand one peer's conversation to whoever
       * answered the dial.
       */
      onEstablished: (proven) => {
        peer = proven;
        options.onProven?.(proven);
        // proved inside our own first send: what answers it is not made yet, and begins below
        if (gate !== undefined) begin(proven);
      },
      onFailed: (cause) => close(`the session with ${who} failed: ${String(cause)}`),
    });

    /** The link is over for the version the far side speaks: remembered, like any refusal. */
    const outversioned = async (found: VersionMismatch): Promise<void> => {
      const proven = peer;
      if (proven === undefined) return close(found.why);
      // only a peer the door would take is believed about an update: a stranger claims any number
      const known = found.newer !== undefined && ((await deps.admits?.(ask(proven))) ?? true);
      if (closed) return;
      if (known && found.newer !== undefined) options.onOutdated?.(proven, found.newer);
      options.onRefused?.(proven);
      close(found.why);
    };
    const ask = (proven: PeerId) => ({ peer: proven, transport: deps.transport });

    /**
     * The version exchange, over the sealed link: its frames never reach the session, and no
     * other frame of the far side does until it has said the version this build speaks.
     */
    const versions = createVersionGate(session, {
      version: deps.version,
      peer: () => peer,
      onMismatch: (found) => void outversioned(found),
    });
    gate = versions;

    /**
     * Our own grant, first, so a door that has not heard of us can read it (see
     * `PRESENTATION_WAIT`): cut to what the far side is in where its access is held here, and
     * whole where it is not, since only the grant itself says which partitions the two share.
     */
    let shown: Uint8Array | undefined;
    const present = (): void => {
      const theirs = peer === undefined ? undefined : deps.grants?.get(peer);
      const wire = deps.grants?.wire(deps.identity.peerId);
      const own = theirs === undefined || wire === undefined ? wire : sliceGrant(wire, theirs);
      const secured = session;
      if (secured === undefined) return;
      shown = own;
      const asked = deps.asks?.();
      const said = [
        ...(asked === undefined ? [] : [grantRequestFrame(deps.identity.peerId, asked)]),
        ...(own === undefined ? [] : [grantFrame(own)]),
      ];
      const sent = Result.try({
        try: () => {
          for (const frame of said) secured.send(frame);
        },
        catch: (cause) => cause,
      });
      // not the link's end: the bridge's own grants follow on attach, and a dead link says so there
      if (sent.isErr())
        deps.onDropped?.(`the grant presented to ${who} did not leave: ${String(sent.error)}`);
    };

    /** Settled by the proven peer's presented grant, verified or not, once one arrives. */
    let presented: ((registered: boolean) => void) | undefined;
    /** What arrived before the door answered, read only for the proven peer's grant. */
    const heard = (frame: Uint8Array): void => {
      if (presented === undefined || peer === undefined) return;
      const decoded = decodeFrame(frame);
      if (decoded.isErr()) return;
      const { value: said } = decoded;
      // by the key the handshake proved, whatever the frame says of itself
      if (said.kind === "grant-request")
        deps.onGrantRequest?.({ ...omitUndefined({ invite: said.invite }), peerId: peer });
      if (said.kind !== "grant") return;
      // the first grant is the presentation, whatever it says: one verify per refused link. A
      // grant for someone else that verifies is registered as a forwarded one would be, and
      // presents nothing for this peer
      const settle = presented;
      presented = undefined;
      const registered = deps.grants?.register(said.wire);
      settle(registered?.isOk() === true && registered.value.device === peer);
    };

    /** The held end, so nothing the far side says between the handshake and the door is lost. */
    const buffered = heldUntilRead(versions.link, heard);

    /** How long a grant takes on a radio that says it is slow, in milliseconds. */
    const travels = (): number => {
      const bits = options.says?.route?.().bandwidthBps;
      return bits === undefined ? 0 : (GRANT_BYTES * 8000) / bits;
    };

    /** Whether the peer presented a grant that verifies, before {@link PRESENTATION_WAIT} ran out. */
    const presentation = (): Promise<boolean> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => settle(false), durationMs(PRESENTATION_WAIT) + travels());
        const settle = (registered: boolean): void => {
          clearTimeout(timer);
          presented = undefined;
          resolve(registered);
        };
        presented = settle;
        // what arrived while the door deliberated first, then whatever arrives after
        for (const frame of buffered.held()) heard(frame);
      });

    /**
     * Reads what a far side presented before it hung up: that it asks to be let in, and its grant,
     * which verifies by itself or is nothing.
     */
    const overheard = (): void => {
      presented = () => undefined;
      for (const frame of buffered.held()) heard(frame);
      presented = undefined;
    };

    const admitted = async (proven: PeerId): Promise<void> => {
      let allowed = await deps.admits?.(ask(proven));
      // whoever is refused is heard first, also where this device holds a grant for it: it may bring
      // a newer one, or ask to be let in again, and hanging up at once would be before that arrives
      if (allowed === false && !closed && deps.grants !== undefined)
        allowed = (await presentation()) && ((await deps.admits?.(ask(proven))) ?? true);
      // a far side whose door refused us has hung up, and may have said why in what it presented:
      // that the key which signed our access was replaced
      if (closed) return overheard();
      // a far side found to speak another version is being hung up on: nothing is attached to it
      if (gate?.barred() === true) return;
      // deny is retry-after-backoff and never a verdict: the next sighting asks again, and a
      // grant or a policy that lands a moment later heals the mesh with no rendezvous
      if (allowed === false) {
        options.onRefused?.(proven);
        const why = `${proven.slice(0, 8)} was not admitted here`;
        setTimeout(() => close(why), durationMs(PARTING) + travels());
        return;
      }
      bridge = deps.attach(buffered, proven, {
        ...omitUndefined({ onBusy: link.onBusy }),
        ...options.says,
        shown: [...(shown === undefined ? [] : [shown]), ...grantsIn(buffered.held())],
        reads: () => versions.reads(),
      });
    };

    const begin = (proven: PeerId): void => {
      // the version first, so nothing else is read by a far side that speaks another
      versions.announce();
      present();
      void admitted(proven);
    };
    // a medium that delivered the far side's hello inside our own send proved it before this line
    if (peer !== undefined) begin(peer);

    return { peer: () => peer, close: (why = "the medium closed this link") => close(why) };
  };

  return {
    bytes: (stream, options = {}) => {
      const link = framed(
        stream,
        omitUndefined({
          onDropped: deps.onDropped,
          maxFrameBytes: options.maxFrameBytes,
        }),
      );
      const upgraded = upgrade(link, options);
      stream.onClose(() => upgraded.close());
      return upgraded;
    },
    frames: (link, options = {}) => upgrade(link, options),
  };
}
