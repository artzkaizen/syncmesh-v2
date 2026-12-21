import type { Engine } from "@syncmesh/engine";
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
