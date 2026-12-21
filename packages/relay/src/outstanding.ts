import type { Cursors, StoredEvent } from "@syncmesh/engine";
import type { TransportContext } from "@syncmesh/transport";

import { eventFrame } from "@syncmesh/transport";
import { relayEnvelope, outgoingEvent, decodeEventCore } from "@syncmesh/wire";

/** A stored event as bytes to send: this device signs its own, and relays another's verbatim. */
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
 *
 * @param again Also offers, first, this device's own writes at or below the room's run that the
 *   key holder has not answered for good ({@link sendUnanswered}).
 */
export async function sendOutstanding(
  context: TransportContext,
  relayCursors: Cursors,
  { sendSafe: send }: { readonly sendSafe: (frame: Uint8Array) => void },
  again = false,
): Promise<Cursors> {
  // before anything above the room's run goes: what it already holds is what is offered again
  if (again) await sendUnanswered(context, relayCursors.get(context.identity.peerId), send);
  const entries = await context.engine.eventsSince(relayCursors);
  if (entries.isErr()) return relayCursors;
  const sent = new Map(relayCursors);
  for (const entry of entries.value) {
    const wire = outgoingEnvelope(entry, context);
    if (wire === undefined) continue;
    send(eventFrame(wire));
    const at = sent.get(entry.event.peerId);
    if (at === undefined || entry.event.seqNum > at)
      sent.set(entry.event.peerId, entry.event.seqNum);
  }
  return sent;
}

/**
 * This device's own writes the key holder has not answered for good, at or below `held`, the run
 * the room said it holds of this device: offered again, so the room answers each one. A write
 * above `held` has just been sent by {@link sendOutstanding} and is answered as it lands
 * (plan/api-redesign.md, 15.1 T6: "devices send the rest again").
 */
async function sendUnanswered(
  context: TransportContext,
  held: number | undefined,
  send: (frame: Uint8Array) => void,
): Promise<void> {
  for (const entry of (await context.unanswered?.()) ?? []) {
    if (entry.event.seqNum > (held ?? 0)) continue;
    const wire = outgoingEnvelope(entry, context);
    if (wire !== undefined) send(eventFrame(wire));
  }
}
