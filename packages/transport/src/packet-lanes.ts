import type { Lane } from "./packet.js";

import { AFTER_BYTES, LARGE, MOST_HELD, SMALL } from "./packet.js";

/** A frame at most this big goes ahead of the big ones: a note, a hello, what lets a device in. */
const SMALL_BYTES = 4096;

/** What one packet carries of a frame. */
export interface Piece {
  readonly lane: Lane;
  readonly frame: number;
  readonly at: number;
  readonly of: number;
  readonly body: Uint8Array;
  seen?: boolean;
}

/**
 * What waits to be sent, cut into pieces: notes first, then the newest value of each slot, then
 * the files.
 *
 * Small frames are numbered among themselves and so are large ones, and each kind arrives in its
 * order. A small one may overtake a large one and never the other way round: the first words of a
 * link are small, and nothing makes sense before them.
 */
export function createPacketLanes(room: () => number) {
  const [small, large]: [Piece[], Piece[]] = [[], []];
  const slots = new Map<string, Uint8Array>();
  const count = { [SMALL]: 0, [LARGE]: 0 };
  let queued = 0;

  const cut = (whole: Uint8Array, lane: Lane): void => {
    let frame = whole;
    if (lane === LARGE) {
      frame = new Uint8Array(AFTER_BYTES + whole.length);
      new DataView(frame.buffer).setUint16(0, count[SMALL]);
      frame.set(whole, AFTER_BYTES);
    }
    const size = room();
    const of = Math.max(1, Math.ceil(frame.length / size));
    if (of > 0xff_ff) throw new RangeError(`${frame.length} bytes is more than ${of} packets`);
    const id = count[lane];
    count[lane] = (id + 1) & 0xff_ff;
    queued += frame.length;
    for (let at = 0; at < of; at += 1)
      (lane === SMALL ? small : large).push({
        lane,
        frame: id,
        at,
        of,
        body: frame.slice(at * size, (at + 1) * size),
      });
  };
  /** The next piece of a lane that has not arrived meanwhile. */
  const from = (lane: Piece[]): Piece | undefined => {
    for (let piece = lane.shift(); piece !== undefined; piece = lane.shift()) {
      queued -= piece.body.length;
      if (piece.seen !== true) return piece;
    }
    return undefined;
  };
  return {
    add: (frame: Uint8Array): void => {
      if (queued + frame.length > MOST_HELD) throw new Error("the radio is behind");
      cut(frame, frame.length <= SMALL_BYTES ? SMALL : LARGE);
    },
    latest: (slot: string, frame: Uint8Array): void => void slots.set(slot, frame),
    /** A piece that did not arrive, ahead of the ones that wait. */
    again: (piece: Piece): void => {
      queued += piece.body.length;
      (piece.lane === SMALL ? small : large).unshift(piece);
    },
    next: (): Piece | undefined => {
      const first = from(small);
      if (first !== undefined) return first;
      const [newest] = slots;
      if (newest === undefined) return from(large);
      slots.delete(newest[0]);
      cut(newest[1], SMALL);
      return from(small);
    },
  };
}
