import type { Engine, StoredEvent } from "@syncmesh/engine";

import { heldAhead } from "@syncmesh/engine";

import type { CursorsFrame } from "./frame.js";
import type { createOffered } from "./offered.js";
import type { BridgeError } from "./outbound.js";
import type { sendOwed as SendOwed } from "./withhold.js";

import { blanksBelow } from "./hand-over.js";
import { sendOwed } from "./withhold.js";

type Gates = Parameters<typeof SendOwed>[1];

/** Sends a peer what it lacks, each time it says where it stands; whether that could be read. */
export const createOwing = (deps: {
  readonly engine: Engine;
  readonly offered: Pick<ReturnType<typeof createOffered>, "left" | "sent">;
  /** Read each time: the peer may not be known yet, and who may read what can change. */
  readonly gates: () => Gates;
  readonly report: (error: BridgeError) => void;
}) => {
  const { engine, offered } = deps;
  return async ({ from, cursors: theirs, ahead }: CursorsFrame): Promise<boolean> => {
    const entries = await engine.eventsSince(theirs);
    if (entries.isErr()) {
      deps.report(entries.error);
      return false;
    }
    // an event they said they already hold above their cursor is not sent again: without that,
    // a peer parking one event it cannot read (D13) is sent the whole tail above the hole on
    // every exchange, and answers with the same cursor every time
    const owed = offered.left(entries.value.filter((entry) => !heldAhead(ahead, entry)));
    const gates = deps.gates();
    const encodeEnvelope = (entry: StoredEvent): Uint8Array | undefined => {
      // asked only for what this peer is really sent, and not for what is kept back from it
      offered.sent(entry.event);
      return gates.encodeEnvelope(entry);
    };
    sendOwed(owed, { ...gates, encodeEnvelope }, await blanksBelow(engine, from, theirs));
    return true;
  };
};
