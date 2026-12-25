import type { PeerId } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { FrameLink } from "./link.js";

import { READS_RECORDS } from "./bundle.js";
import { KIND, frameClass } from "./frame-parts.js";
import { decodeFrame, versionFrame } from "./frame.js";

/**
 * The one protocol version of plan/api-redesign.md 15.0, as two devices say it to each other.
 *
 * A device-to-device link has no room to pick a version for it, so each end says its own as the
 * first sealed frame of a proven link, and again whenever a session starts over on it. A build
 * that speaks another would drop what it cannot read and stall with no word; a far side that
 * says another version ends the link on both sides, and the older side knows it needs an update.
 *
 * Nothing waits and nothing is closed for silence. Sessions on one link can start over while
 * frames are in flight, and a version sealed for a session that is gone opens for nobody: so a
 * frame from a far side whose version has not been heard is read as it was before the exchange.
 * Each end says its version at every start of a session, and reading the other's is enough for
 * either end to end the link.
 */
export const PROTOCOL_VERSION = 5;

/** Why a link was ended at the gate, and whether this device is the one that needs an update. */
export interface VersionMismatch {
  readonly why: string;
  /** The version the far side said, when it is past this build's. */
  readonly newer?: number;
}

/** What the gate needs of the link it stands on. */
export interface VersionGateOptions {
  /** The version this build speaks. Default {@link PROTOCOL_VERSION}. */
  readonly version?: number | undefined;
  /** Who the handshake proved is on the far side, for the sentence a mismatch is said in. */
  readonly peer: () => PeerId | undefined;
  /**
   * The far side said another version: the link is over, and nothing it sends from here on is
   * passed to the session.
   */
  readonly onMismatch: (mismatch: VersionMismatch) => void;
}

/** A proven link with the version exchange taken out of what its reader sees. */
export interface VersionGate {
  /** The link as the session reads it: every frame but the version frames, until the versions differ. */
  readonly link: FrameLink;
  /** Says this build's version to the far side; `false` when it did not leave. */
  readonly announce: () => boolean;
  /** Whether the far side was found to speak another version: nothing may be attached to the link. */
  readonly barred: () => boolean;
  /** What the far side said it can read beside single frames; zero until it has said. */
  readonly reads: () => number;
  readonly close: () => void;
}

const short = (peer: PeerId | undefined): string => peer?.slice(0, 8) ?? "the peer";

/** The mismatch a far side speaking `theirs` is, to a build speaking `ours`; none when they agree. */
const mismatch = (
  peer: PeerId | undefined,
  ours: number,
  theirs: number,
): VersionMismatch | undefined => {
  if (theirs === ours) return undefined;
  const [mine, yours] = [String(ours), String(theirs)];
  return theirs > ours
    ? {
        why: `${short(peer)} speaks protocol ${yours} and this build speaks ${mine}: this device needs an update`,
        newer: theirs,
      }
    : { why: `${short(peer)} speaks protocol ${yours}, older than this build's ${mine}` };
};

/**
 * Stands the version exchange on one sealed link: reads every version frame the far side sends
 * and passes the rest on. The far side says its version again whenever it starts a new session
 * on the link, so a version that changes under an open session is heard too.
 */
export function createVersionGate(session: FrameLink, options: VersionGateOptions): VersionGate {
  const ours = options.version ?? PROTOCOL_VERSION;
  const listeners = new Set<(frame: Uint8Array) => void>();
  let barred = false;
  let reads = 0;

  const bar = (found: VersionMismatch): void => {
    if (barred) return;
    barred = true;
    options.onMismatch(found);
  };

  const off = session.onFrame((frame) => {
    if (barred) return;
    if (frameClass(frame) === KIND.version) {
      const decoded = decodeFrame(frame);
      // unreadable is unsaid: whatever follows it is a frame with no version before it
      if (decoded.isErr() || decoded.value.kind !== "version") return;
      ({ reads } = decoded.value);
      const found = mismatch(options.peer(), ours, decoded.value.version);
      if (found !== undefined) bar(found);
      return;
    }
    // read whether or not its version was heard: a version sealed for a session that is gone
    // opens for nobody, and silence about a version is no version said
    for (const listener of listeners) listener(frame);
  });

  const link: FrameLink = {
    send: (frame) => session.send(frame),
    onFrame: (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    close: () => {
      off();
      listeners.clear();
      session.close?.();
    },
  };
  const { sendLatest } = session;
  if (sendLatest !== undefined) Object.assign(link, { sendLatest });

  return {
    link,
    announce: () =>
      Result.try({
        try: () => session.send(versionFrame(ours, READS_RECORDS)),
        catch: (cause) => cause,
      }).isOk(),
    barred: () => barred,
    reads: () => reads,
    close: off,
  };
}
