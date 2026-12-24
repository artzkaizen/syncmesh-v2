import type { Unsubscribe } from "@syncmesh/engine";

import { createHub } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";
import { bytesToHex, hexToBytes } from "@syncmesh/wire";

import type { Transport } from "./transport.js";
import type { LinkSays, Upgraded, Upgrader } from "./upgrade.js";

import { createBackoff } from "./admission.js";
import { shouldDial } from "./discovery.js";
import { createPacketLink } from "./packet-link.js";
import { LARGE, MOST_HELD, packetRun, SMALL } from "./packet.js";
import { createFrameTransport } from "./transport.js";

/**
 * What the device says of one link. Pass on what the radio reports, each time it reports it, and
 * leave out what it does not: a link that says nothing is measured.
 */
export interface LinkFacts {
  /** Bits a second. Only where measuring begins. */
  readonly capacity?: number;
  /** Milliseconds until an answer. Only where measuring begins. */
  readonly delay?: number;
  /** Signal strength in dBm, as the radio reads it. A falling one has the link checked early. */
  readonly signal?: number;
  /** The most bytes one packet holds. 1,200 where nothing is said. */
  readonly packetBytes?: number;
  /** Each byte costs somebody money: used only while no free link reaches the device. */
  readonly metered?: boolean;
  /** It carries nothing for now. */
  readonly suspended?: boolean;
}

/** One device in reach, as a transport hands it over. */
export interface LinkTo {
  /**
   * Hands bytes to the radio, and returns at once. A throw means it has no room, and the bytes go
   * again later.
   */
  readonly send: (bytes: Uint8Array) => void;
  /** The channel is a socket: bytes arrive in order, and none is lost. Absent, it is packets that may be. */
  readonly stream?: boolean;
  /** The library is done with this link, and nothing given to it is read any more. */
  readonly close?: () => void;
}

/** The transport's end of one link. */
export interface MediumLink {
  /** Bytes that came in on it. */
  readonly received: (bytes: Uint8Array) => void;
  /** The device is gone. */
  readonly closed: () => void;
  readonly report: (facts: LinkFacts) => void;
}

/** What a transport is given to speak through. */
export interface Medium {
  /** Eight bytes to put in the air, so that other devices find this one. */
  readonly announcement: Uint8Array;
  /**
   * Another device's announcement was heard; say so each time it is. `connect` is called where
   * this device is the one of the two to connect, and is not linked to that one already.
   */
  readonly found: (announcement: Uint8Array, connect: () => void) => void;
  /** A device is in reach: call it on both sides, whichever of them connected. */
  readonly link: (to: LinkTo) => MediumLink;
}

/** A transport as somebody writes it. */
export interface TransportDefinition {
  /** What it is called in a log and in the status of a link. */
  readonly name: string;
  /** Turns the radio on; what it returns turns it off. */
  readonly open: (medium: Medium) => (() => void) | Promise<() => void>;
}

/** Where a link begins before it was measured or said anything. */
const [FIRST_SPEED, FIRST_PACKET] = [1_000_000, 1200];
const ANNOUNCED = 8;
/** How long a device leaves it to the other one to connect. */
const OTHER_CONNECTS_MS = 10_000;
/** A signal this many decibels under its best is a link that may be ending. */
const WEAKER = 10;

/** What a medium said of one link so far, in the words the session reads. */
const linkFacts = () => {
  const weak = createHub<void>();
  let facts: LinkFacts = {};
  let [signal, best]: [number | undefined, number] = [undefined, -Infinity];
  const says: LinkSays = {
    route: () => ({
      direct: true,
      bandwidthBps: facts.capacity ?? FIRST_SPEED,
      ...omitUndefined({
        delayMs: facts.delay,
        metered: facts.metered,
        suspended: facts.suspended,
      }),
    }),
    onWeak: (listener) => weak.subscribe(listener),
  };
  return {
    says,
    packetBytes: () => facts.packetBytes ?? FIRST_PACKET,
    report: (said: LinkFacts): void => {
      facts = { ...facts, ...said };
      if (said.signal === undefined) return;
      // one reading is off by several decibels with nobody moving, so it is their average that tells
      signal = signal === undefined ? said.signal : 0.9 * signal + 0.1 * said.signal;
      best = Math.max(best, signal);
      if (signal > best - WEAKER) return;
      best = signal;
      weak.emit();
    },
  };
};

/** Bytes that came in before anybody read, kept in order until somebody does. */
const heldUntilRead = (over: () => void) => {
  const readers = createHub<Uint8Array>();
  let early: Uint8Array[] | undefined = [];
  let size = 0;
  return {
    give: (bytes: Uint8Array): void => {
      if (early === undefined) return readers.emit(bytes);
      size += bytes.length;
      if (size > MOST_HELD) return over();
      early.push(bytes.slice());
    },
    read: (reader: (bytes: Uint8Array) => void): Unsubscribe => {
      const off = readers.subscribe(reader);
      const waiting = early ?? [];
      early = undefined;
      for (const bytes of waiting) reader(bytes);
      return off;
    },
  };
};

/** Opens one link over a device in reach, and hands back what its transport tells it. */
const openLink = (to: LinkTo, upgrade: Upgrader, live: Set<() => void>, met: Met) => {
  const { proven, refused } = met;
  const { says, packetBytes, report } = linkFacts();
  const ended = createHub<void>();
  let over = false;
  let up: Upgraded | undefined;
  const end = (): void => {
    if (over) return;
    over = true;
    live.delete(end);
    ended.emit();
    up?.close();
    to.close?.();
  };
  live.add(end);
  const options = {
    says,
    onProven: (peer: string) => ended.subscribe(proven(peer)),
    onRefused: refused,
    onClosed: end,
  };
  const held = heldUntilRead(end);
  let first: Uint8Array | undefined;
  const received = (bytes: Uint8Array): void => {
    first ??= bytes;
    held.give(bytes);
  };
  // a step later, so what the transport reports as it makes the link holds for its first packet too
  queueMicrotask(() => {
    if (over) return;
    if (to.stream !== true && first !== undefined && isLeftover(first, met.ended)) return end();
    if (to.stream === true) {
      const onClose = (listener: () => void) => ended.subscribe(listener);
      up = upgrade.bytes({ write: to.send, onData: held.read, onClose, close: end }, options);
      return;
    }
    const packets = createPacketLink({ send: to.send, packetBytes, onSilent: end, onOver: end });
    ended.subscribe(() => {
      packets.link.close?.();
      const run = packets.farRun();
      if (run !== undefined) met.ended.set(run, performance.now());
    });
    up = upgrade.frames({ ...packets.link, close: end }, options);
    held.read(packets.received);
  });
  return { received, closed: end, report };
};

/** What a transport keeps of the devices it met. */
interface Met {
  /** Notes that a device is linked, and answers what to do once it is not. */
  readonly proven: (peer: string) => () => void;
  /** A door said no to it: it is not dialled again for a while, however often it is heard. */
  readonly refused: (peer: string) => void;
  /** The far ends of links that are over, and since when. */
  readonly ended: Map<number, number>;
}

/** How long packets of a link that is over may still come in. */
const LATE_MS = 10_000;

/**
 * Whether the first packet a link is made for says nothing new: it is one of a link that is over,
 * or answers one. Two devices that hang up on each other would else be brought together again by
 * what was still under way, without end.
 */
const isLeftover = (packet: Uint8Array, ended: Map<number, number>): boolean => {
  const now = performance.now();
  for (const [run, at] of ended) if (now - at > LATE_MS) ended.delete(run);
  return (packet[0] !== SMALL && packet[0] !== LARGE) || ended.has(packetRun(packet));
};

/**
 * A transport from whatever moves bytes: a radio, a native module, a library in Rust or C.
 *
 * It says who is in reach, hands bytes over and passes on what the device reports. Cutting them to
 * size, sending again what was lost, encryption, which of two devices connects and which link
 * carries what are done for it.
 *
 * @example
 * const zigbee = (stick: Stick) =>
 *   createTransport({
 *     name: "zigbee",
 *     open: (medium) => {
 *       stick.onDevice((device) => {
 *         const link = medium.link({ send: (bytes) => device.write(bytes) });
 *         device.onData(link.received);
 *         device.onGone(link.closed);
 *         device.onQuality((q) => link.report({ signal: q.rssi, capacity: q.bitrate }));
 *       });
 *       return () => stick.close();
 *     },
 *   });
 */
export function createTransport({ name, open }: TransportDefinition): Transport {
  let stop: (() => void) | undefined;
  const live = new Set<() => void>();
  return createFrameTransport({
    name,
    open: async (ctx, _attach, upgrade) => {
      const announcement = hexToBytes(ctx.identity.peerId).unwrap().slice(0, ANNOUNCED);
      const mine = bytesToHex(announcement);
      // a slow radio takes seconds to prove a link, and is not to be asked for a second one meanwhile
      const ended = new Map<number, number>();
      const tries = createBackoff({ firstMs: 5000, maxMs: 60_000 });
      /** How many links there are to each device, by what it announces. */
      const linked = new Map<string, number>();
      /** Since when each device is heard and not linked. */
      const waited = new Map<string, number>();
      const doors = createBackoff({ firstMs: 10_000, maxMs: 300_000 });
      const refused = (peer: string): void => doors.failed(peer.slice(0, mine.length));
      const proven: Met["proven"] = (peer) => {
        const key = peer.slice(0, mine.length);
        const count = (by: number): void => void linked.set(key, (linked.get(key) ?? 0) + by);
        count(1);
        tries.succeeded(key);
        return () => count(-1);
      };
      stop = await open({
        announcement,
        found: (heard, connect) => {
          const key = bytesToHex(heard);
          if (key === mine || (linked.get(key) ?? 0) > 0) return void waited.delete(key);
          const since = waited.get(key) ?? performance.now();
          waited.set(key, since);
          // the other one is to connect; where it does not hear this device, it never will
          if (!shouldDial(mine, key) && performance.now() - since < OTHER_CONNECTS_MS) return;
          if (!tries.ready(key) || !doors.ready(key)) return;
          // until the link is proven this is one try, and the next waits longer
          tries.failed(key);
          connect();
        },
        link: (to) => openLink(to, upgrade, live, { proven, refused, ended }),
      });
    },
    close: () => {
      for (const end of live) end();
      stop?.();
      stop = undefined;
    },
  });
}
