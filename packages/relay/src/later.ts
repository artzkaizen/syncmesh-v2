import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { createBackoff, eventFrame } from "@syncmesh/transport";
import { outgoingEvent, verifyAnswer } from "@syncmesh/wire";

import type { SendFrame } from "./outstanding.js";

/** How often a write told "later" looks whether its wait is up. */
const LOOK_EVERY_MS = 100;

/**
 * Offers again a write of this device's own that the key holder answered `later`
 * (plan/api-redesign.md, 15.1 part 5: over the budget, the oldest waiting write is answered
 * "send again later" and dropped). The key holder kept nothing of it, and its author's later
 * writes stand behind it in every reader's run: while the link stays up nothing else would send
 * it again. Each `later` for the same write doubles the wait, up to the ceiling every redial
 * uses; any other answer to it ends the waiting.
 *
 * A wait that outlives its session offers the write on whatever socket the device has by then:
 * the key holder holds nothing of it either way, and a write offered twice is taken once.
 *
 * @returns `heard`, told every answer frame off the link.
 */
export function createLaterOffers(
  context: Pick<TransportContext, "engine" | "identity" | "crypto" | "answers" | "trust">,
  send: SendFrame,
) {
  const self = context.identity.peerId;
  const backoff = createBackoff();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  const offer = async (seq: SeqNum): Promise<void> => {
    // SAFETY: one below a sequence number is a position, and 0 is no position at all
    const below = new Map<PeerId, SeqNum>(seq > 1 ? [[self, (seq - 1) as SeqNum]] : []);
    const held = await context.engine.eventsSince(below);
    const entry = held
      .unwrapOr([])
      .find(({ event }) => event.peerId === self && event.seqNum === seq);
    const wire =
      entry === undefined || entry.event.blank !== undefined
        ? undefined
        : outgoingEvent(entry.event, context.identity, context.crypto);
    if (wire !== undefined) send(eventFrame(wire), entry?.event.id);
  };

  const wait = (seq: SeqNum): void => {
    clearTimeout(timers.get(seq));
    const look = (): void => {
      if (!backoff.ready(String(seq))) {
        timers.set(seq, setTimeout(look, LOOK_EVERY_MS));
        return;
      }
      timers.delete(seq);
      void offer(seq);
    };
    timers.set(seq, setTimeout(look, LOOK_EVERY_MS));
  };

  return {
    heard: (wire: Uint8Array): void => {
      const answer = verifyAnswer(wire).unwrapOr(undefined);
      const holder = context.answers?.keyHolder ?? context.trust;
      if (answer === undefined || answer.author !== self || answer.signer !== holder) return;
      for (let at = Number(answer.seq); at <= answer.through; at += 1) {
        // SAFETY: a number between two sequence numbers of one answer is a sequence number
        const seq = at as SeqNum;
        if (answer.verdict === "later") {
          backoff.failed(String(seq));
          wait(seq);
        } else {
          backoff.succeeded(String(seq));
          clearTimeout(timers.get(seq));
          timers.delete(seq);
        }
      }
    },
  };
}
