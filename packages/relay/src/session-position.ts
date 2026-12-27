import type { Cursors, Engine, Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { Temporal, durationMs } from "@syncmesh/temporal";
import { cursorsFrame } from "@syncmesh/transport";

import type { RelayFrame } from "./frames.js";
import type { createRoomCustody } from "./room-custody.js";
import type { SessionHooks } from "./session.js";

import { movedPositionFrame } from "./frames.js";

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

/** What this device tells the room it holds: its cursors, or a held log's runs for that room. */
export const positionFrame = (engine: Engine, self: PeerId, hooks: SessionHooks): Uint8Array =>
  hooks.holds === undefined
    ? ownCursorsFrame(engine, self)
    : cursorsFrame(self, hooks.holds.cursors());

const isSame = (one: Cursors, other: Cursors): boolean =>
  one.size === other.size && [...one].every(([author, seq]) => other.get(author) === seq);

/** Whoever reads only whole positions is told one this often while something moves. */
const WHOLE_EVERY = Temporal.Duration.from({ seconds: 60 });

/**
 * What this session says of positions, and hears. To a room that reads it, a device says only what
 * moved since the last time: in a crowd each write moves everybody, and a whole position names all
 * of them.
 */
export const createPositions = (
  { engine, identity, now = () => Temporal.Now.instant() }: TransportContext,
  hooks: SessionHooks,
) => {
  const self = identity.peerId;
  const read = (): Cursors => hooks.holds?.cursors() ?? engine.coverage().synced;
  let reads = false;
  let floor = engine.floor();
  let said: { readonly cursors: Cursors; readonly at: number } | undefined;
  const sayAll = (): void => {
    said = { at: performance.now(), cursors: new Map(read()) };
    floor = engine.floor();
    hooks.sendSafe(positionFrame(engine, self, hooks));
  };
  /** The authors that moved; nothing where only a whole position says what is so now. */
  const moved = (): Cursors | undefined => {
    if (!reads || said === undefined || !isSame(engine.floor(), floor)) return undefined;
    if (performance.now() - said.at > durationMs(WHOLE_EVERY)) return undefined;
    const now = read();
    for (const [author, seq] of said.cursors) if ((now.get(author) ?? 0) < seq) return undefined;
    return new Map([...now].filter(([author, seq]) => said?.cursors.get(author) !== seq));
  };
  return {
    /** The room says whether it reads what moved. */
    greeted: ({ moves }: { readonly moves: boolean }): void => void (reads = moves),
    /** A join has caught up: this device's position and build go out, whole, then the hook fires. */
    begin: (): void => {
      // that this device reads it as well
      if (reads) hooks.sendSafe(movedPositionFrame(self, new Map()));
      sayAll();
      hooks.onCaughtUp();
    },
    /** This device may be further than it said last. */
    say: (): void => {
      const cursors = moved();
      if (cursors === undefined || said === undefined) return sayAll();
      if (cursors.size === 0) return;
      said = { at: said.at, cursors: new Map(read()) };
      hooks.sendSafe(movedPositionFrame(self, cursors));
    },
    /** Another device came this far, and stands with everybody else where it said it did. */
    heard: ({ from, cursors }: Extract<RelayFrame, { readonly kind: "moved" }>): void => {
      hooks.onPeerHeard?.(from);
      const before = engine.acksAt().get(from);
      const all = new Map([...(before?.cursors ?? []), ...cursors]);
      engine.acknowledge(from, all, now(), before?.schemaVersion);
    },
  };
};

/** Another device sat down in the room, or says how far it came. Whether it was one of the two. */
export const hearPeer = (
  frame: RelayFrame,
  places: ReturnType<typeof createPositions>,
  custody: Pick<ReturnType<typeof createRoomCustody>, "seated" | "heard">,
): boolean => {
  if (frame.kind === "seated") custody.seated(frame.peer);
  else if (frame.kind === "moved") {
    places.heard(frame);
    custody.heard(frame.from);
  } else return false;
  return true;
};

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
  positions: Pick<ReturnType<typeof createPositions>, "say">,
  caughtUp: () => boolean,
): Unsubscribe => {
  if (hooks.holds === undefined) return () => undefined;
  const offParked = engine.onQuarantine(({ event }) => custody.parked(event.peerId));
  const offStored = engine.onStored((entries) => {
    if (caughtUp() && entries.some(({ event }) => event.peerId !== engine.peerId)) positions.say();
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
