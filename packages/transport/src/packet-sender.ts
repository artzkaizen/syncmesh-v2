import type { Piece } from "./packet-lanes.js";

import { createPacketLanes } from "./packet-lanes.js";
import { HEAD, OVER, OVER_BYTES, SEEN_BITS, SEEN_HEAD } from "./packet.js";

/** A packet passed by this many later ones did not arrive (RFC 9002). */
const PASSED = 3;
/** And after this many times what an answer usually takes (RFC 9002). */
const PATIENCE = 1.125;
/** The longest wait between two tries. */
const LONGEST_MS = 4000;
/** Nothing at all came back for this long: nobody is there. */
const SILENT_MS = 30_000;

export interface PacketLinkOptions {
  /** Hands one packet to the radio. A throw is one packet lost, and it goes again. */
  readonly send: (packet: Uint8Array) => void;
  /** What one packet holds, read each time: a radio renegotiates it. */
  readonly packetBytes: () => number;
  /** What was sent has had no answer of any kind for half a minute. */
  readonly onSilent?: () => void;
  /** The far side ended the link. */
  readonly onOver?: () => void;
}

interface Flight {
  readonly piece: Piece;
  readonly sentAt: number;
  readonly size: number;
  /** How many bytes had arrived when this left: what tells the speed. */
  readonly delivered: number;
}

/**
 * The sending half: frames cut into packets, what was not seen to arrive sent again.
 *
 * Losing a packet does not slow it down. On a radio a lost packet is mostly noise, and a sender
 * that halves its speed at each one crawls on a link that is only noisy. How much is under way
 * follows what is seen to arrive (as BBR does), and a radio that is full shows as a longer wait.
 */
export function createPacketSender(options: PacketLinkOptions) {
  const run = Math.floor(Math.random() * 0x1_00_00);
  const packetSize = (): number => Math.max(HEAD + 1, options.packetBytes());
  const lanes = createPacketLanes(() => packetSize() - HEAD);
  const flying = new Map<number, Flight>();
  let [number, flyingBytes, delivered] = [0, 0, 0];
  let [rtt, least, spread] = [100, Infinity, 50];
  let speed = 0;
  let speeds: { readonly at: number; readonly value: number }[] = [];
  let [window, growing, probes] = [8, true, 0];
  let loss = 0;
  let [newestSeen, heardAt] = [-1, performance.now()];
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const allowed = (): number => {
    if (speed === 0 || growing) return window * packetSize();
    return Math.max(8 * packetSize(), 2 * speed * Math.max(4, least));
  };

  const put = (piece: Piece): void => {
    const packet = new Uint8Array(HEAD + piece.body.length);
    const head = new DataView(packet.buffer);
    head.setUint8(0, piece.lane);
    head.setUint16(1, run);
    head.setUint32(3, number);
    head.setUint16(7, piece.frame);
    head.setUint16(9, piece.at);
    head.setUint16(11, piece.of);
    packet.set(piece.body, HEAD);
    // an idle link is not a silent one: the wait begins with the first thing that has no answer
    if (flying.size === 0 && probes === 0) heardAt = performance.now();
    flying.set(number, { piece, sentAt: performance.now(), size: packet.length, delivered });
    number += 1;
    flyingBytes += packet.length;
    try {
      options.send(packet);
    } catch {
      // the radio was full or away: nothing says it arrived, so it goes again
    }
  };
  /** Passed by later ones, and older than an answer takes: it did not arrive. */
  const isLost = (at: number, flight: Flight, now: number): boolean =>
    newestSeen - at >= PASSED && now - flight.sentAt >= PATIENCE * rtt;
  const arm = (): void => {
    clearTimeout(timer);
    if (flying.size === 0 || closed) return;
    const [[at, oldest] = [Infinity, undefined]] = flying;
    // one already passed by others is waited for no longer than an answer takes
    if (oldest !== undefined && newestSeen - at >= PASSED) {
      const left = oldest.sentAt + PATIENCE * rtt - performance.now();
      timer = setTimeout(sweep, Math.max(1, left + 1));
      return;
    }
    timer = setTimeout(late, Math.min(LONGEST_MS, (rtt + 4 * spread + 10) * 2 ** probes));
  };
  function sweep(): void {
    const now = performance.now();
    for (const [at, flight] of flying) if (isLost(at, flight, now)) again(at, flight);
    pump();
  }
  const pump = (): void => {
    while (!closed && flyingBytes < allowed()) {
      const piece = lanes.next();
      if (piece === undefined) break;
      put(piece);
    }
    arm();
  };
  const again = (at: number, flight: Flight): void => {
    flying.delete(at);
    flyingBytes -= flight.size;
    if (flight.piece.seen !== true) lanes.again(flight.piece);
  };
  /** Nothing was heard for long: what waits longest goes again, less and less often. */
  function late(): void {
    if (performance.now() - heardAt > SILENT_MS) return options.onSilent?.();
    probes = Math.min(probes + 1, 5);
    const oldest = [...flying].slice(0, probes === 1 ? 8 : 2);
    for (const [at, flight] of oldest) again(at, flight);
    for (const _ of oldest) {
      const piece = lanes.next();
      if (piece !== undefined) put(piece);
    }
    arm();
  }

  const heardSeen = (packet: Uint8Array): void => {
    const head = new DataView(packet.buffer, packet.byteOffset);
    // about the packets of a link that was here before
    if (head.getUint16(1) !== run) return;
    const newest = head.getUint32(3);
    const now = performance.now();
    heardAt = now;
    newestSeen = Math.max(newestSeen, newest);
    let [came, gone] = [0, 0];
    for (const [at, flight] of flying) {
      const back = newest - at;
      if (back < 0) break;
      const seen = back < SEEN_BITS && ((packet[SEEN_HEAD + (back >> 3)] ?? 0) >> (back & 7)) & 1;
      if (seen) {
        flight.piece.seen = true;
        flying.delete(at);
        flyingBytes -= flight.size;
        delivered += flight.size;
        came += 1;
        if (back === 0) {
          const took = now - flight.sentAt;
          // the first answer is worth more than the guess it replaces
          if (least === Infinity) [rtt, spread] = [took, took / 2];
          spread = 0.75 * spread + 0.25 * Math.abs(rtt - took);
          rtt = 0.875 * rtt + 0.125 * took;
          least = Math.min(least * 1.001, took);
          const value = (delivered - flight.delivered) / Math.max(1, took);
          speeds = [
            ...speeds.filter((each) => now - each.at < Math.max(300, 10 * rtt)),
            { at: now, value },
          ];
          const fastest = Math.max(...speeds.map((each) => each.value));
          if (growing && delivered > 40 * packetSize() && fastest < speed * 1.02) growing = false;
          speed = fastest;
        }
      } else if (isLost(at, flight, now)) {
        again(at, flight);
        gone += 1;
      }
    }
    if (came > 0) probes = 0;
    loss = 0.95 * loss + 0.05 * (gone / Math.max(1, came + gone));
    if (growing) window += came;
    pump();
  };

  return {
    /** Which packets the far side has. */
    heard: heardSeen,
    send: (frame: Uint8Array): void => {
      lanes.add(frame);
      pump();
    },
    sendLatest: (slot: string, frame: Uint8Array): void => {
      lanes.latest(slot, frame);
      pump();
    },
    /** What was seen: bits a second, the share lost lately, and the wait for an answer. */
    measured: () => ({ speed: speed * 8000, loss, delay: rtt }),
    /** Ends it, and tells the far side, which hears it or finds out by the silence. */
    close: (): void => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const packet = new Uint8Array(OVER_BYTES);
      packet[0] = OVER;
      new DataView(packet.buffer).setUint16(1, run);
      try {
        options.send(packet);
      } catch {
        // the radio is what ended
      }
    },
  };
}
