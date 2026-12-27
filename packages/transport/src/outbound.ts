import type {
  Ahead,
  Cursors,
  Engine,
  Hub,
  Interest,
  StoredEvent,
  Unsubscribe,
} from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { EventCrypto, Identity } from "@syncmesh/wire";

import { belowFloor } from "@syncmesh/engine";
import { TaggedError, omitUndefined } from "@syncmesh/result";
import { relayEnvelope, outgoingEvent } from "@syncmesh/wire";

import type { BridgeOptions } from "./bridge.js";
import type { FrameClass } from "./frame-parts.js";
import type { FrameLink } from "./link.js";
import type { Asks } from "./moved.js";
import type { Withheld } from "./withheld.js";

import { READS_AHEAD, READS_BUNDLES, READS_MOVES, READS_SHORT } from "./bundle.js";
import { tableNames } from "./divergence.js";
import { KIND } from "./frame-parts.js";
import { cursorsFrame, digestFrame } from "./frame.js";
import { movedFrame } from "./moved.js";
import { createOutbox } from "./outbox.js";
import { openDigests } from "./withheld.js";

/**
 * The sending half of a session, and the two ways it can fail. Kept out of the bridge because
 * the two halves have almost nothing to say to each other: everything here turns state we
 * already hold into bytes, and everything there decides what arriving bytes mean.
 */

/** A relayed event whose author's signature was never stored cannot leave — nobody else can sign it. */
export class Unsendable extends TaggedError("Unsendable")<{ id: string; message: string }> {}

export class SendFailed extends TaggedError("SendFailed")<{ message: string; cause: unknown }> {}

export type BridgeError =
  | Unsendable
  | SendFailed
  | { readonly _tag: string; readonly message: string };

/** What one link sends, and the one place a send that failed becomes a reported error. */
export interface OutboundDeps {
  readonly link: FrameLink;
  readonly engine: Engine;
  readonly identity: Identity;
  readonly interest: Interest | undefined;
  readonly scope: string;
  readonly errors: Hub<BridgeError>;
  /** What the far side said it can read (`bundle.ts`). */
  readonly reads?: () => number;
  /** Whether the far side is sure to know this device: it named it, or holds its access. */
  readonly knows?: (peer: PeerId) => boolean;
  /** What this device seals its own events with (book ch. 14); absent, they leave in the clear. */
  readonly crypto?: EventCrypto;
  /** The gated tables (D24), left out of the digest: devices admitted different rows agree. */
  readonly withheld?: Withheld;
}

/** What the outbound half needs, assembled so an absent capability stays absent (D12-A). */
export const outboundDeps = (
  link: FrameLink,
  options: BridgeOptions,
  scope: string,
  errors: OutboundDeps["errors"],
): OutboundDeps => ({
  link,
  engine: options.engine,
  identity: options.identity,
  interest: options.interest,
  scope,
  errors,
  ...omitUndefined({
    crypto: options.crypto,
    withheld: options.withheld,
    reads: options.reads,
  }),
});

const changedSince = (before: Cursors, now: Cursors): Cursors =>
  new Map([...now].filter(([author, seq]) => before.get(author) !== seq));
const sameCursors = (one: Cursors, other: Cursors): boolean =>
  one.size === other.size && changedSince(one, other).size === 0;

/**
 * Everything one link sends, offered to the outbox under the class each frame already is. A
 * failure to send is reported rather than thrown — a loud failure is recoverable by resync, a
 * silent one is divergence (RFC-0005).
 */
export function createOutbound(deps: OutboundDeps) {
  const { link, engine, identity, interest, scope, errors, reads = () => 0 } = deps;
  /** Where the far side was last told that this device stands, and whether that was in parts. */
  let told: { readonly at: Cursors; readonly floor: Cursors; readonly ahead: string } | undefined;
  let inPart = false;

  /** The one place a failed send becomes a value — and presence, the one class allowed to vanish. */
  const deliver = (
    cls: FrameClass,
    what: string,
    frame: Uint8Array,
    slot: string | undefined,
  ): void => {
    try {
      if (slot !== undefined && link.sendLatest !== undefined) link.sendLatest(slot, frame);
      else link.send(frame);
    } catch (cause) {
      if (cls !== KIND.presence)
        errors.emit(new SendFailed({ message: `${what} did not leave`, cause }));
    }
  };
  const isKnown = (said: Cursors) => (peer: PeerId) =>
    reads() >= READS_SHORT && (said.has(peer) || deps.knows?.(peer) === true);
  const { send, drain } = createOutbox(deliver, { together: () => reads() >= READS_BUNDLES });

  /**
   * This device signs its own events, encoding them once as it signs; another peer's is relayed
   * as the bytes it arrived as, which `relayEnvelope` is the one place that decides.
   */
  const encodeEnvelope = (entry: StoredEvent): Uint8Array | undefined => {
    // a blank is the key holder's, whoever's write it stands for: relayed as it was signed
    if (entry.event.peerId === identity.peerId && entry.event.blank === undefined)
      return outgoingEvent(entry.event, identity, deps.crypto);
    const wire = relayEnvelope(entry);
    if (wire === undefined) {
      errors.emit(
        new Unsendable({ id: String(entry.event.id), message: "no stored signature to relay" }),
      );
    }
    return wire;
  };

  /**
   * What we hold, counted after the events we owed them have gone out and stamped with both halves
   * of where we stood when we counted — the cursors and what sits above them. Those are what let
   * the far side tell divergence from a peer that is merely a fold ahead or behind (D13).
   */
  const sendDigest = (answers: number): void =>
    send(
      KIND.digest,
      "digest",
      digestFrame(
        scope,
        engine.coverage().synced,
        openDigests(deps.withheld, tableNames(engine.digest(interest))),
        engine.ahead(),
        answers,
      ),
    );

  /** What changed since the far side was last told, and no more than that. */
  const moved = (
    before: NonNullable<typeof told>,
    now: { readonly at: Cursors; readonly ahead: Ahead; readonly said: string },
    asks: Asks | undefined,
  ): Uint8Array => {
    const isSame = reads() >= READS_AHEAD && now.said === before.ahead;
    const ahead = isSame ? undefined : now.ahead;
    return movedFrame(changedSince(before.at, now.at), ahead, asks, isKnown(before.at));
  };

  /** The frame that says where this device stands; from nothing, where `cursors` is left out. */
  const position = (cursors: Cursors | undefined, how: "moved" | Asks | undefined): Uint8Array => {
    const at = cursors ?? new Map();
    const [floor, ahead] = [engine.floor(), engine.ahead()];
    const said = JSON.stringify([...ahead]);
    const isPart = cursors !== undefined && how !== undefined && reads() >= READS_MOVES;
    const before = isPart ? told : undefined;
    inPart = before !== undefined && sameCursors(before.floor, floor);
    told = cursors && { ahead: said, at, floor };
    // a list of everybody who ever wrote, after each note, would grow with the group
    if (before !== undefined && inPart)
      return moved(before, { ahead, at, said }, how === "moved" ? undefined : how);
    const below = floor.size === 0 ? undefined : floor;
    return cursorsFrame(identity.peerId, at, ahead, below, engine.schemaVersion);
  };

  /**
   * Our position — the contiguous cursors, and what we hold above them — sent once whatever the
   * caller is already doing has finished. The second half only narrows what the far side bothers
   * to send: a peer that ignores it re-sends a run we then skip. `fromNothing`, asked as the frame
   * leaves, sends no cursors at all, which asks for the whole run (D23). The floor this device's
   * log was compacted below rides along (D46), so a peer under it knows to ask for state.
   */
  const cursorsAfter = (
    queue: Promise<unknown>,
    fromNothing?: () => boolean,
    /** What goes with them, said the moment before, so that both leave as one. */
    beside?: () => void,
    /**
     * This device moved on, and the far side knows from where: only what changed is said, and
     * whether it asks for what comes after.
     */
    how?: "moved" | Asks,
    /** Asked from nothing, everything is wanted, however long: this says so, once it does. */
    all?: () => void,
  ): Promise<void> =>
    queue.then(async () => {
      const cursors = await engine.cursors();
      if (cursors.isErr()) return;
      const whole = fromNothing?.() !== true;
      const frame = position(whole ? cursors.value : undefined, how);
      beside?.();
      send(inPart ? KIND.moved : KIND.cursors, "cursors", frame);
      if (whole || reads() < READS_AHEAD) return;
      send(KIND.moved, "cursors", movedFrame(new Map(), undefined, "all"));
      all?.();
    });

  return { send, drain, encodeEnvelope, sendDigest, cursorsAfter, saidInPart: () => inPart };
}

/** Tell existing links when another link brings events or installs state in their place. */
export function announceProgress(engine: Engine, sendCursors: () => void): Unsubscribe {
  const offFolds = engine.onFoldBatch((batch) => {
    if (batch.source === "remote") sendCursors();
  });

  // A snapshot can advance the floor without a remote fold, even on an empty final page
  // after documents. Already connected neighbours need that floor to request state (D46).
  let announced = engine.floor();
  const offAdopt = engine.onAdopt(({ floor }) => {
    if (floor === undefined || belowFloor(announced, floor).size === 0) return;
    announced = floor;
    sendCursors();
  });

  return () => {
    offFolds();
    offAdopt();
  };
}
