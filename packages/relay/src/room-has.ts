import type { Cursors } from "@syncmesh/engine";
import type { SyncEvent } from "@syncmesh/kernel";

/**
 * What this device knows the room to hold: where its `hello` said it stands, and what went to it or
 * came from it since. Whatever is above that is what the room is sent.
 */
export const createRoomHas = () => {
  let held: Cursors = new Map();
  return {
    cursors: (): Cursors => held,
    /** The room says where it stands. */
    began: (cursors: Cursors): void => {
      held = new Map(cursors);
    },
    /** This one was sent to the room, or by it. One that others come before says nothing of those. */
    has: ({ peerId, seqNum }: Pick<SyncEvent, "peerId" | "seqNum">): void => {
      if (seqNum === (held.get(peerId) ?? 0) + 1) held = new Map(held).set(peerId, seqNum);
    },
    /** It was sent everything up to here, and may have moved on meanwhile. */
    reached: (cursors: Cursors): void => {
      const now = new Map(held);
      for (const [author, seq] of cursors) if (seq > (now.get(author) ?? 0)) now.set(author, seq);
      held = now;
    },
  };
};
