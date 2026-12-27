import type { Cursors, StoredEvent } from "@syncmesh/engine";
import type { SyncEvent } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { eventFrame } from "@syncmesh/transport";
import { relayEnvelope, outgoingEvent, decodeEventCore } from "@syncmesh/wire";

import type { createRoomHas } from "./room-has.js";

/** A stored event as bytes to send: this device signs its own, and relays another's verbatim. */
/** Puts a frame on the link; a write is named, so that it is known when the room does not take it. */
export type SendFrame = (frame: Uint8Array, write?: string) => void;

const outgoingEnvelope = (entry: StoredEvent, ctx: TransportContext): Uint8Array | undefined => {
  const { event, core } = entry;
  // a blank is the key holder's, whoever's write it stands for: relayed as it was signed
  if (event.blank !== undefined) return relayEnvelope(entry);
  if (event.peerId === ctx.identity.peerId) return outgoingEvent(event, ctx.identity, ctx.crypto);
  // Only the original author can seal and re-sign clear history from an older deployment.
  if (event.partition && ctx.crypto?.requiresSeal?.(event.partition)) {
    if (!core || !decodeEventCore(core).unwrapOr(undefined)?.sealed) return;
  }
  return relayEnvelope(entry);
};

/**
 * Everything this device holds above `relayCursors`, whoever wrote it, sent to the room — and the
 * cursors moved past what was sent, so the next call sends the difference rather than the run.
 *
 * Not only what this device authored: a peer with a radio and a network is the only way an event
 * written where there is no network ever reaches one, and forwarding is the whole of carrying it.
 * A log that cannot be read sends nothing and leaves the cursors where they were.
 */
export async function sendOutstanding(
  context: TransportContext,
  relayCursors: Cursors,
  { sendSafe: send }: { readonly sendSafe: SendFrame },
): Promise<Cursors> {
  const entries = await context.engine.eventsSince(relayCursors);
  if (entries.isErr()) return relayCursors;
  const sent = new Map(relayCursors);
  for (const entry of entries.value) {
    const wire = outgoingEnvelope(entry, context);
    if (wire === undefined) continue;
    send(eventFrame(wire), entry.event.id);
    const at = sent.get(entry.event.peerId);
    if (at === undefined || entry.event.seqNum > at)
      sent.set(entry.event.peerId, entry.event.seqNum);
  }
  return sent;
}

/**
 * This device's own writes the key holder has not answered for good, at or below `held`, the run
 * the room said it holds of this device: offered again, so the room answers each one. A write
 * above `held` will be sent by {@link sendOutstanding} and is answered as it lands
 * (plan/api-redesign.md, 15.1 T6: "devices send the rest again").
 */
export async function sendUnanswered(
  context: TransportContext,
  held: number,
  send: SendFrame,
): Promise<void> {
  for (const entry of (await context.unanswered?.()) ?? []) {
    if (entry.event.seqNum > held) continue;
    const wire = outgoingEnvelope(entry, context);
    if (wire !== undefined) send(eventFrame(wire), entry.event.id);
  }
}

/** Sends the room a write of this device's own, just made, where it is told of them now. */
export const sendWritten =
  (
    { identity, crypto }: TransportContext,
    hooks: { readonly sendSafe: SendFrame },
    room: Pick<ReturnType<typeof createRoomHas>, "has">,
    isTold: () => boolean,
  ) =>
  (event: SyncEvent): void => {
    if (!isTold()) return;
    const wire = outgoingEvent(event, identity, crypto);
    if (!wire) return;
    hooks.sendSafe(eventFrame(wire), event.id);
    room.has(event);
  };
