import type { Ahead, Engine, StoredEvent } from "@syncmesh/engine";
import type { PeerId, SeqNum, SyncEvent } from "@syncmesh/kernel";
import type { EventCrypto, Identity } from "@syncmesh/wire";

import { interestFrom, narrows } from "@syncmesh/engine";
import { outgoingEvent } from "@syncmesh/wire";

import type { FrameClass } from "./frame-parts.js";
import type { ReadGate } from "./read-gate.js";
import type { Withheld } from "./withheld.js";

import { KIND } from "./frame-parts.js";
import { eventFrame, withheldFrame } from "./frame.js";
import { withholds } from "./withheld.js";

/**
 * The two halves of withholding on a peer link (D40): the sender keeps back what the far peer's
 * grant does not cover and names it, and the receiver stops waiting for what was named.
 *
 * Named by sequence rather than claimed as a reach, because a radio loses frames. A reach — "you
 * hold my run up to 9" — would carry a receiver past an event lost in transit as surely as past
 * one withheld on purpose, and nothing would ever offer the lost one again. A sequence named as
 * withheld is skipped; a sequence not named still stops the cursor, and the next exchange asks.
 */

/** Where a link's frames go: the outbox, under the class each frame already is. */
type Emit = (cls: FrameClass, what: string, frame: Uint8Array) => void;

/** One diff for one peer: what to send, and what its grant kept back, per author. */
export interface SplitDiff {
  readonly send: readonly StoredEvent[];
  readonly withheld: Ahead;
}

export function splitDiff(
  entries: readonly StoredEvent[],
  gate: ReadGate,
  peer: PeerId | undefined,
): SplitDiff {
  const send: StoredEvent[] = [];
  const withheld = new Map<PeerId, SeqNum[]>();
  for (const entry of entries) {
    if (!gate.withholds(peer, entry.event)) {
      send.push(entry);
      continue;
    }
    const seqs = withheld.get(entry.event.peerId) ?? [];
    seqs.push(entry.event.seqNum);
    withheld.set(entry.event.peerId, seqs);
  }
  return { send, withheld };
}

/** The frame naming what was kept back, or `undefined` when nothing was. */
export const createWithheldNotice = (
  gate: ReadGate,
  peer: PeerId | undefined,
  withheld: Ahead,
): Uint8Array | undefined =>
  withheld.size === 0 ? undefined : withheldFrame(gate.scope(peer), withheld);

/** What a link's live send needs: who signs, whether routing put the frame here, the gate. */
export interface OfferDeps {
  readonly identity: Identity;
  readonly carries?: (message: { readonly cls: FrameClass; readonly bytes: number }) => boolean;
  readonly crypto?: EventCrypto;
  readonly readGate?: ReadGate;
  /** The authority-visibility tables (D24), which no peer link carries. */
  readonly withheld?: Withheld;
}

/** Sends what goes with events about to leave: the records of authors the peer cannot judge without. */
export type Beside = (
  events: readonly SyncEvent[],
  /** Whether these answer what the far side says it lacks: a record sent before may be lost too. */
  options: { readonly again: boolean },
) => void;

/**
 * Signs the event and offers it to this link, unless routing put it on another one (E28) or it
 * writes a table only the authority's gate may hand out (D24).
 *
 * The size weighed is the **frame's**, not the event's: what occupies a medium is what goes on it.
 * Answers how many bytes left on this link: none where the peer may not have it, and `undefined`
 * where another link carries it. An absent `carries` emits — a link with no routing behind it carries everything, which is what
 * every link did before link admission and what one whose peer is unknown must keep doing.
 */
export const offerEvent = (
  event: SyncEvent,
  options: OfferDeps,
  peer: PeerId | undefined,
  emit: Emit,
  beside: Beside,
  ahead = false,
): number | undefined => {
  const { identity, carries, crypto, readGate } = options;
  if (withholds(options.withheld, event)) return 0;
  // what the far peer may not read is named instead of sent (D40), on every link alike: routing
  // decides which link carries a frame, never whether a peer may read it
  if (readGate?.withholds(peer, event) === true) {
    const named = createWithheldNotice(readGate, peer, new Map([[event.peerId, [event.seqNum]]]));
    if (named !== undefined) emit(KIND.withheld, "withheld", named);
    return 0;
  }
  const wire = outgoingEvent(event, identity, crypto);
  if (!wire) return 0;
  const frame = eventFrame(wire, ahead);
  if (carries?.({ cls: KIND.event, bytes: frame.length }) === false) return undefined;
  beside([event], { again: false });
  emit(KIND.event, "event", frame);
  return frame.length;
};

/**
 * A diff answered to one peer: the events it may read, then the frame naming the ones it may not
 * — after the events, so the peer folds what it was sent before it skips what it was not. A gated
 * row is never one of either: only the authority's gate decides who reads it (D24).
 */
export function sendOwed(
  diff: readonly StoredEvent[],
  deps: {
    readonly gate: ReadGate | undefined;
    readonly peer: PeerId | undefined;
    readonly withheld: Withheld | undefined;
    readonly encodeEnvelope: (entry: StoredEvent) => Uint8Array | undefined;
    readonly send: Emit;
    readonly beside: Beside;
    /** They come before others of their authors that are still to be sent. */
    readonly ahead?: boolean;
  },
  /** The blanks at or below the peer's positions it was not offered yet ({@link sendBlanks}). */
  blanks: readonly StoredEvent[] = [],
): void {
  const { gate, peer, encodeEnvelope, send } = deps;
  const owed = diff.filter((entry) => !withholds(deps.withheld, entry.event));
  const split =
    gate === undefined ? { send: owed, withheld: new Map() } : splitDiff(owed, gate, peer);
  deps.beside(
    split.send.map(({ event }) => event),
    { again: true },
  );
  for (const entry of split.send) {
    const wire = encodeEnvelope(entry);
    if (wire !== undefined) send(KIND.event, "event", eventFrame(wire, deps.ahead));
  }
  const named = gate === undefined ? undefined : createWithheldNotice(gate, peer, split.withheld);
  if (named !== undefined) send(KIND.withheld, "withheld", named);
  sendBlanks(blanks, deps);
}

/**
 * Sends blanks a peer was not offered, past the same gates an event passes and with no notice
 * of the ones held back: a blank names a partition and rows, and goes only where its event would.
 */
export function sendBlanks(
  blanks: readonly StoredEvent[],
  deps: Parameters<typeof sendOwed>[1],
): void {
  const { gate, peer, encodeEnvelope, send } = deps;
  const open = blanks.filter((entry) => !withholds(deps.withheld, entry.event));
  const sent = gate === undefined ? open : splitDiff(open, gate, peer).send;
  deps.beside(
    sent.map(({ event }) => event),
    { again: true },
  );
  for (const entry of sent) {
    const wire = encodeEnvelope(entry);
    if (wire !== undefined) send(KIND.event, "event", eventFrame(wire));
  }
}

/** What the receiving half needs: the engine it folds into, and the holdback it drains. */
export interface WithheldIntake {
  readonly engine: Engine;
  /** Absent in an ungranted mesh, which takes no withheld frame at all. */
  readonly gate: ReadGate | undefined;
  /** The peer the link's handshake proved; `undefined` on a link that runs none. */
  readonly from: PeerId | undefined;
  readonly drain: (author: PeerId) => readonly StoredEvent[];
}

/**
 * Takes a withheld frame: per author, folds what the holdback can release, then steps the cursor
 * over each named sequence it now stands directly below, and folds again — until it stands below
 * one nobody named. Taken only under this device's own entitlement: a frame judged by some other
 * grant is a claim about a slice this device does not hold, and adopting it is how a cursor comes
 * to describe events nobody will send. And only about a run its sender may speak for
 * ({@link ReadGate.attests}): the author's own, or any run from the issuer.
 *
 * Nothing is vouched for here. A receipt claims a whole run (D28), and a cursor that stepped over
 * a withheld sequence stands past an event this device never held.
 */
export async function takeWithheld(
  intake: WithheldIntake,
  scope: string,
  withheld: Ahead,
): Promise<void> {
  const { engine, gate, from, drain } = intake;
  if (gate === undefined || scope !== gate.own()) return;
  // cursors still scoped to a narrower grant keep that scope: a sequence the wider grant withholds
  // the narrower one did too, and relabelling would claim the runs the wider grant lets in, which
  // only a re-page delivers (repage.ts)
  const held = engine.coverage().scope;
  const label =
    held !== undefined && !narrows(interestFrom(scope), interestFrom(held)) ? held : scope;
  for (const [author, seqs] of withheld) {
    if (!gate.attests(from, author)) continue;
    for (;;) {
      const ready = drain(author);
      if (ready.length > 0) {
        const folded = await engine.receiveBatch(ready);
        if (folded.isErr()) return;
      }
      const at = Number(engine.coverage().synced.get(author) ?? 0);
      const next = seqs.find((seq) => Number(seq) === at + 1);
      if (next === undefined) break;
      engine.adoptCoverage({ synced: new Map([[author, next]]), local: new Map(), scope: label });
    }
  }
}
