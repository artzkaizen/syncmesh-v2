import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import { createHub } from "@syncmesh/engine";
import { omitUndefined } from "@syncmesh/result";
import { bytesToHex, hexToBytes } from "@syncmesh/wire";

import type { LinkFacts } from "./link-facts.js";
import type { RadioCosts, Search } from "./search.js";
import type { Transport } from "./transport.js";
import type { Upgraded, Upgrader } from "./upgrade.js";

import { createBackoff } from "./admission.js";
import { shouldDial } from "./discovery.js";
import { linkFacts } from "./link-facts.js";
import { createPacketLink } from "./packet-link.js";
import { LARGE, MOST_HELD, packetRun, SMALL } from "./packet.js";
import { isWorthDialling } from "./places.js";
import { createFrameTransport } from "./transport.js";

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
  /**
   * Hears how hard to look for other devices, at once and each time it changes: a radio that waits
   * all day the way it looks for somebody empties a battery. Where nothing listens, the radio is
   * switched off and on as a whole instead, and off only while it holds no link.
   *
   * @example
   * medium.onSearch((how) => {
   *   if (how === "off") return radio.stopScan();
   *   radio.scan(how === "wait" ? "lowPower" : "fast");
   * });
   */
  readonly onSearch: (listener: (how: Search) => void) => void;
}

/** A transport as somebody writes it. */
export interface TransportDefinition {
  /** What it is called in a log and in the status of a link. */
  readonly name: string;
  /** Turns the radio on; what it returns turns it off. */
  readonly open: (medium: Medium) => (() => void) | Promise<() => void>;
  /**
   * Opens something another device can join, where a radio cannot simply find it: a hotspot. What it
   * answers is handed to the other device over a link the two have already, encrypted, and there
   * goes to {@link TransportDefinition.join}. Nothing, where this device cannot open one.
   */
  readonly host?: Transport["host"];
  /** Joins what another device opened, and answers how to leave it. Links are made as always. */
  readonly join?: Transport["join"];
  /**
   * What `benchRadio` measured of it on a phone (`@syncmesh/react-native/bench`). Without it the radio counts as dear: it does not wait
   * while another one can, and is switched on for something to send.
   */
  readonly costs?: RadioCosts;
  /**
   * How many devices one is linked to at a time, of all it hears; 8 where nothing is said. A note
   * reaches the others through them, so a few are enough in a crowd of any size.
   */
  readonly maxLinks?: number;
  /**
   * The phone asks its owner each time it is used, as it does before it joins a hotspot. Such a radio
   * is switched on only for something a person waits for with the app open, and only where no radio
   * that asks nobody can do it.
   */
  readonly asksOwner?: boolean;
}

const MOST_LINKS = 8;
const ANNOUNCED = 8;
/**
 * How long a device leaves it to the other one to connect; one that has nobody waits less, because
 * the other one may have links enough and look for none.
 */
const OTHER_CONNECTS_MS = 10_000;
const LONELY_WAITS_MS = 2000;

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
const openLink = (
  to: LinkTo,
  upgrade: Upgrader,
  live: Set<() => void>,
  met: Met,
  onEnd: () => void,
  /** There is no place for it: it is let go, and told so. */
  full: boolean,
) => {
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
    onEnd();
  };
  live.add(end);
  const options = {
    says: { ...says, onGone: end },
    onProven: (peer: PeerId) => ended.subscribe(proven(peer, end)),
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
    if (full && to.stream === true) return end();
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
    if (full) {
      // it has to be heard first: a goodbye names the run that it ends
      held.read(packets.received);
      return end();
    }
    up = upgrade.frames({ ...packets.link, close: end }, options);
    held.read(packets.received);
  });
  return { received, closed: end, report };
};

/** What a transport keeps of the devices it met. */
interface Met {
  /** Notes that a device is linked, and answers what to do once it is not. */
  readonly proven: (peer: PeerId, end: () => void) => () => void;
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
export function createTransport(definition: TransportDefinition): Transport {
  const { name, open, costs, host, join, asksOwner, maxLinks = MOST_LINKS } = definition;
  const live = new Set<() => void>();
  /** Who each proven link is to, by what ends it. */
  const reached = new Map<() => void, PeerId>();
  let how: Search = "look";
  let listeners: ((how: Search) => void)[] = [];
  let stop: (() => void) | undefined;
  /** Switches it on, with what the running mesh gave it; nothing while no mesh runs it. */
  let begin: (() => Promise<void>) | undefined;
  /** One change of the switch after the other: opening takes a radio its time. */
  let turning: Promise<void> = Promise.resolve();

  const off = (): void => {
    stop?.();
    stop = undefined;
    listeners = [];
  };
  const follow = async (): Promise<void> => {
    if (begin === undefined) return;
    if (how !== "off" && stop === undefined) await begin();
    else if (how === "off" && listeners.length === 0 && live.size === 0) off();
  };
  const turn = (): void => {
    // one that will not open again is as one that hears nobody: the mesh goes on without it
    turning = turning.then(follow).catch(() => undefined);
  };

  const transport = createFrameTransport({
    name,
    open: async (ctx, _attach, upgrade) => {
      const { announcement, found, met } = createMeetings(
        ctx.identity.peerId,
        reached,
        () => live.size,
        maxLinks,
      );
      const medium: Medium = {
        announcement,
        found,
        // one more than it keeps: it may be somebody who has nobody, for whom another one goes
        link: (to) => openLink(to, upgrade, live, met, turn, live.size > maxLinks),
        onSearch: (listener) => {
          listeners.push(listener);
          listener(how);
        },
      };
      begin = async () => {
        stop = await open(medium);
      };
      if (how !== "off") await begin();
    },
    close: () => {
      begin = undefined;
      for (const end of live) end();
      off();
    },
  });
  return {
    ...transport,
    ...omitUndefined({ costs, host, join, asksOwner }),
    maxLinks: () => maxLinks,
    reaches: () => new Set(reached.values()),
    drop: (peer) => {
      for (const [end, id] of reached) if (id === peer) end();
    },
    search: (next) => {
      if (next === how) return;
      how = next;
      for (const listener of listeners) listener(how);
      turn();
    },
  };
}

/** Who was heard, who is linked, and which of the two connects. */
const createMeetings = (
  peerId: PeerId,
  reached: Map<() => void, PeerId>,
  /** How many links it has or is making, and how many it keeps. */
  links: () => number,
  most: number,
) => {
  const announcement = hexToBytes(peerId).unwrap().slice(0, ANNOUNCED);
  const mine = bytesToHex(announcement);
  const ended = new Map<number, number>();
  // a slow radio takes seconds to prove a link, and is not to be asked for a second one meanwhile
  const tries = createBackoff({ firstMs: 5000, maxMs: 60_000 });
  /** How many links there are to each device, by what it announces. */
  const linked = new Map<string, number>();
  /** Since when each device is heard and not linked. */
  const waited = new Map<string, number>();
  const doors = createBackoff({ firstMs: 10_000, maxMs: 300_000 });
  const met: Met = {
    ended,
    refused: (peer) => doors.failed(peer.slice(0, mine.length)),
    proven: (peer, end) => {
      reached.set(end, peer);
      const key = peer.slice(0, mine.length);
      const count = (by: number): void => void linked.set(key, (linked.get(key) ?? 0) + by);
      count(1);
      tries.succeeded(key);
      return () => {
        reached.delete(end);
        count(-1);
      };
    },
  };
  const patience = (): number => (links() === 0 ? LONELY_WAITS_MS : OTHER_CONNECTS_MS);
  const found: Medium["found"] = (heard, connect) => {
    const key = bytesToHex(heard);
    if (key === mine || (linked.get(key) ?? 0) > 0) return void waited.delete(key);
    const since = waited.get(key) ?? performance.now();
    waited.set(key, since);
    // the other one is to connect; where it does not hear this device, it never will
    if (!shouldDial(mine, key) && performance.now() - since < patience()) return;
    if (!isWorthDialling(links(), most, "room") || !tries.ready(key) || !doors.ready(key)) return;
    // until the link is proven this is one try, and the next waits longer
    tries.failed(key);
    connect();
  };
  return { announcement, found, met };
};
