import type { Engine, Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import { cursorsFrame } from "@syncmesh/transport";

import type { createRoomCustody } from "./room-custody.js";
import type { SessionHooks } from "./session.js";

/**
 * Our contiguous position, for every other peer's `delivered`, with the schema this build
 * declares (D31) for their fleet reading. Index 5 needs index 3 written, so a versioned frame
 * says what is held above the cursors too, truthfully; an undeclared one is the frame it was.
 * The floor this device's log was compacted below rides at index 4 (D46), as on a peer link, so
 * a device below it that reaches this one only through the room is told (gaps U52).
 *
 * Sent after every fold of a remote batch, and once each join has caught up: the room's join
 * frame for us carries no version, and a device that only writes folds nothing remote.
 */
export const ownCursorsFrame = (engine: Engine, self: PeerId): Uint8Array => {
  const { schemaVersion } = engine;
  const floor = engine.floor();
  return floor.size === 0 && schemaVersion === undefined
    ? cursorsFrame(self, engine.coverage().synced)
    : cursorsFrame(self, engine.coverage().synced, engine.ahead(), floor, schemaVersion);
};

/** A join that has caught up: our position and build go out, then the hook fires. */
export const caughtUpAnnounced = (engine: Engine, self: PeerId, hooks: SessionHooks): void => {
  hooks.sendSafe(positionFrame(engine, self, hooks));
  hooks.onCaughtUp();
};

/** What this device tells the room it holds: its cursors, or a held log's runs for that room. */
export const positionFrame = (engine: Engine, self: PeerId, hooks: SessionHooks): Uint8Array =>
  hooks.holds === undefined
    ? ownCursorsFrame(engine, self)
    : cursorsFrame(self, hooks.holds.cursors());

/**
 * What a held log says for itself, nothing on any other device. A parked event is noted as the
 * room hands it over, not as a frame arrives. How far the log goes is said once what a peer wrote
 * is stored, a blank included: its runs count an event when it is stored, which is after it is
 * told as folded, so a position said from the fold was always one batch old.
 */
export const heldLog = (
  engine: Engine,
  custody: ReturnType<typeof createRoomCustody>,
  hooks: SessionHooks,
  caughtUp: () => boolean,
): Unsubscribe => {
  if (hooks.holds === undefined) return () => undefined;
  const offParked = engine.onQuarantine(({ event }) => custody.parked(event.peerId));
  const offStored = engine.onStored((entries) => {
    if (caughtUp() && entries.some(({ event }) => event.peerId !== engine.peerId))
      hooks.sendSafe(positionFrame(engine, engine.peerId, hooks));
  });
  return () => {
    offParked();
    offStored();
  };
};

/**
 * Whether a session has been abandoned, and the way to abandon it: nothing after that is acted
 * on, and the device's next join asks from nothing.
 */
export function createFate(reentitled: (() => void) | undefined) {
  let abandoned = false;
  return {
    abandoned: (): boolean => abandoned,
    abandon: (): void => {
      abandoned = true;
      reentitled?.();
    },
  };
}
