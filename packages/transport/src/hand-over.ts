import type { Cursors, Engine, StoredEvent } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import { relayEnvelope } from "@syncmesh/wire";

import type { AnswerCarrier } from "./answers.js";
import type { FrameClass } from "./frame-parts.js";

import { KIND } from "./frame-parts.js";
import { answerFrame, eventFrame } from "./frame.js";

/**
 * What one link hands its peer about the peer's own writes: the key holder's answers this device
 * carries for it, and the blanks that stand for writes of its that were refused. The peer holds
 * those writes, so no exchange of positions would ever offer it either
 * (plan/api-redesign.md, 15.0 part 3). Each blank is handed over once per link.
 */
export function createHandOver(
  engine: Pick<Engine, "blanksBy">,
  answers: AnswerCarrier | undefined,
  send: (cls: FrameClass, what: string, frame: Uint8Array) => void,
) {
  const handed = new Set<string>();
  return async (author: PeerId): Promise<void> => {
    for (const wire of answers?.carried(author) ?? [])
      send(KIND.answer, "answer", answerFrame(wire));
    const blanks = await engine.blanksBy(author);
    for (const entry of blanks.unwrapOr([])) {
      const wire = handed.has(entry.event.id) ? undefined : relayEnvelope(entry);
      if (wire === undefined) continue;
      handed.add(entry.event.id);
      send(KIND.event, "event", eventFrame(wire));
    }
  };
}

/** Per engine and peer, the blanks this process has already offered that peer. */
const offered = new WeakMap<object, Map<PeerId, Set<string>>>();

/**
 * The blanks this device holds that stand at or below a peer's own positions and that it has
 * not offered that peer yet (plan/api-redesign.md, 15.0 part 3: whoever holds a blank hands it
 * over in place of the event, and a device that does hold the event removes it). The peer's
 * positions are past them, so no exchange of positions would offer them: it may hold the write
 * one of them rules out. Each is offered a peer once while this process runs, whatever the
 * link, so two devices that meet often do not hand each other every blank each time.
 */
export async function blanksBelow(
  engine: Pick<Engine, "blanksHeld">,
  peer: PeerId,
  theirs: Cursors,
): Promise<readonly StoredEvent[]> {
  const peers = offered.get(engine) ?? new Map<PeerId, Set<string>>();
  offered.set(engine, peers);
  const handed = peers.get(peer) ?? new Set<string>();
  peers.set(peer, handed);
  const held = (await engine.blanksHeld()).unwrapOr([]);
  const due = held.filter(
    ({ event }) => event.seqNum <= (theirs.get(event.peerId) ?? 0) && !handed.has(event.id),
  );
  for (const { event } of due) handed.add(event.id);
  return due;
}
