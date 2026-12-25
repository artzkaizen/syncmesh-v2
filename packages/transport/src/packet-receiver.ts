import type { PacketLinkOptions } from "./packet-sender.js";

import {
  AFTER_BYTES,
  ahead,
  HEAD,
  LARGE,
  MOST_HELD,
  OVER_BYTES,
  packetRun,
  SEEN,
  SEEN_BITS,
  SEEN_HEAD,
  SMALL,
} from "./packet.js";

/** The frames of one kind that came and were not handed on. */
const createLane = () => ({
  next: 0,
  frames: new Map<number, { readonly pieces: Map<number, Uint8Array>; readonly of: number }>(),
});

/** The receiving half: says which packets came, and puts frames back together, each kind in its order. */
export function createPacketReceiver(
  options: PacketLinkOptions,
  onFrame: (frame: Uint8Array) => void,
) {
  /** Which opening of the far side is heard, and the one before it, whose late packets are nothing. */
  let [run, before]: [number | undefined, number | undefined] = [undefined, undefined];
  let held = 0;
  let [top, bits, unsaid] = [-1, new Uint8Array(SEEN_BITS / 8), 0];
  let sayTimer: ReturnType<typeof setTimeout> | undefined;
  /** What came of each kind and was not handed on, by its number, and the number that is next. */
  const lanes = { [SMALL]: createLane(), [LARGE]: createLane() };
  const say = (): void => {
    clearTimeout(sayTimer);
    [sayTimer, unsaid] = [undefined, 0];
    const size = Math.min(SEEN_BITS / 8, options.packetBytes() - SEEN_HEAD);
    const packet = new Uint8Array(SEEN_HEAD + size);
    packet[0] = SEEN;
    const head = new DataView(packet.buffer);
    head.setUint16(1, run ?? 0);
    head.setUint32(3, top);
    packet.set(bits.subarray(0, size), SEEN_HEAD);
    try {
      options.send(packet);
    } catch {
      // the next one says the same and more
    }
  };
  const set = (all: Uint8Array, bit: number): void => {
    all[bit >> 3] = (all[bit >> 3] ?? 0) | (1 << (bit & 7));
  };
  const mark = (at: number): void => {
    if (at > top) {
      const moved = new Uint8Array(bits.length);
      const by = at - top;
      for (let i = 0; i + by < SEEN_BITS; i += 1)
        if (((bits[i >> 3] ?? 0) >> (i & 7)) & 1) set(moved, i + by);
      [bits, top] = [moved, at];
    }
    const back = top - at;
    if (back < SEEN_BITS) set(bits, back);
  };
  /** Whether this is a packet of the far side as it is now; one that opened again starts over. */
  const current = (of: number): boolean => {
    if (of === run) return true;
    if (of === before) return false;
    [before, run, top, bits, held] = [run, of, -1, new Uint8Array(SEEN_BITS / 8), 0];
    for (const lane of Object.values(lanes)) {
      lane.frames.clear();
      lane.next = 0;
    }
    return true;
  };
  const heardData = (packet: Uint8Array): void => {
    const head = new DataView(packet.buffer, packet.byteOffset);
    if (!current(head.getUint16(1))) return;
    const [at, id] = [head.getUint32(3), head.getUint16(7)];
    const [piece, of] = [head.getUint16(9), head.getUint16(11)];
    const bytes = packet.length - HEAD;
    // a stranger may say it has more to come than this device would ever hold
    if (piece >= of || held + bytes > MOST_HELD || of > MOST_HELD / bytes) return;
    const skipped = at > top + 1;
    mark(at);
    unsaid += 1;
    if (unsaid >= 8 || skipped) say();
    else sayTimer ??= setTimeout(say, 5);
    const lane = packet[0] === SMALL ? lanes[SMALL] : lanes[LARGE];
    if (ahead(id, lane.next) < 0) return;
    const frame = lane.frames.get(id) ?? { pieces: new Map<number, Uint8Array>(), of };
    lane.frames.set(id, frame);
    if (frame.of !== of || frame.pieces.has(piece)) return;
    frame.pieces.set(piece, packet.slice(HEAD));
    held += bytes;
    handOn();
  };
  /** The next frame of a lane, once all of it is here. */
  const ready = (lane: ReturnType<typeof createLane>): Uint8Array | undefined => {
    const frame = lane.frames.get(lane.next);
    return frame === undefined || frame.pieces.size < frame.of ? undefined : whole(frame.pieces);
  };
  const passed = (lane: ReturnType<typeof createLane>, size: number): void => {
    lane.frames.delete(lane.next);
    lane.next = (lane.next + 1) & 0xff_ff;
    held -= size;
  };
  function handOn(): void {
    for (let frame = ready(lanes[SMALL]); frame !== undefined; frame = ready(lanes[SMALL])) {
      passed(lanes[SMALL], frame.length);
      onFrame(frame);
    }
    for (let frame = ready(lanes[LARGE]); frame !== undefined; frame = ready(lanes[LARGE])) {
      if (ahead(new DataView(frame.buffer).getUint16(0), lanes[SMALL].next) > 0) return;
      passed(lanes[LARGE], frame.length);
      onFrame(frame.subarray(AFTER_BYTES));
    }
  }
  const whole = (pieces: ReadonlyMap<number, Uint8Array>): Uint8Array => {
    const size = [...pieces.values()].reduce((sum, each) => sum + each.length, 0);
    const frame = new Uint8Array(size);
    let to = 0;
    for (let at = 0; at < pieces.size; at += 1) {
      const piece = pieces.get(at) ?? new Uint8Array(0);
      frame.set(piece, to);
      to += piece.length;
    }
    return frame;
  };

  return {
    heard: heardData,
    /**
     * Whether this says that the link it came on is over, and not the one before it. A device that
     * was turned away hears nothing else of the far side.
     */
    isOver: (packet: Uint8Array): boolean =>
      packet.length === OVER_BYTES && (run === undefined || run === packetRun(packet)),
    /** Which opening of the far side was heard last. */
    run: () => run,
    close: (): void => clearTimeout(sayTimer),
  };
}
