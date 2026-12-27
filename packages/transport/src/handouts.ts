import type { PeerId } from "@syncmesh/kernel";

import type { Bridge } from "./bridge.js";
import type { createOutbox } from "./outbox.js";

import { KIND } from "./frame-parts.js";
import { grantFrame, grantRequestFrame, presenceFrame } from "./frame.js";
import { presenceSlot } from "./presence.js";

/** What a session sends because it was told to, and not because of where either end stands. */
export const createHandouts = (
  self: PeerId,
  send: ReturnType<typeof createOutbox>["send"],
): Pick<Bridge, "requestGrant" | "sendGrant" | "sendPresence"> => ({
  requestGrant: (invite) =>
    send(KIND.grantRequest, "grant-request", grantRequestFrame(self, invite)),
  sendGrant: (wire) => send(KIND.grant, "grant", grantFrame(wire)),
  // ordered after the events, and its failure swallowed rather than reported: on a full radio
  // a dropped ephemeral is the correct outcome, not an error (D16)
  // and slotted: a radio that backs up keeps this author's newest value per topic, not a queue
  sendPresence: (wire) => send(KIND.presence, "presence", presenceFrame(wire), presenceSlot(wire)),
});
