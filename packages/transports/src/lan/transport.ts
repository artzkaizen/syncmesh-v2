import type { Search, Transport, TransportCondition } from "@syncmesh/transport";

import { Result, omitUndefined, panic } from "@syncmesh/result";
import { createBackoff, createDiscovery, createFrameTransport } from "@syncmesh/transport";

import type { LanAddress, LanNetwork } from "./network.js";

import { MAX_ROOM_BYTES, announcement, readAnnouncement } from "./advert.js";
import { createBeacon } from "./beacon.js";
import { createChoosing } from "./choosing.js";
import { createDialler } from "./dialler.js";
import { createLinks } from "./links.js";

/**
 * The fast offline room: every device on one access point, found by multicast and linked over
 * streams (book ch. 16).
 *
 * Both roles run at once, because a room needs both: this device announces so it can be found
 * and listens so it can find. Which end dials is decided by {@link shouldDial} and nothing else,
 * so exactly one of any pair connects and the other accepts.
 *
 * Everything above a link is the bridge's: grants, cursors, the gap rule, resync. This file owns
 * only what is true of a local network — who is on it, who dials, and where an arriving byte
 * belongs.
 *
 * Every link is encrypted, with no setting that says otherwise. An access point carries
 * everyone's packets past everyone's network card, and the café's is not the clinic's: what the
 * bridge is handed is always a `secureLink`, so a peer that will not do the handshake gets
 * nothing across.
 */

export interface LanOptions {
  /**
   * The room. One access point is not one mesh: two apps on the café's Wi-Fi are two rooms, and
   * a device that dialled across them would open a link the bridge refuses for its whole life.
   */
  readonly id: string;
  readonly network: LanNetwork;
  readonly name?: string;
  /** How often this device repeats its announcement. Default 2s: cheap, and a lost one costs a beat. */
  readonly announceEveryMs?: number;
  /** How long a peer stays known after its last announcement. Default is discovery's. */
  readonly ttlMs?: number;
  /** Within how long the devices of a network dial one that has a place. Default 300 ms. */
  readonly spreadMs?: number;
  /** How many devices this one links to, of all that are heard. Default {@link DEFAULT_LAN_LINKS}. */
  readonly maxLinks?: number;
  /**
   * How often a connection that has gone quiet is prodded, and at 2.5× that, given up on.
   *
   * The only thing on this medium that ever notices a socket the network abandoned: an access
   * point that goes away closes nothing and reports nothing, so a link nobody is measuring is a
   * link this device holds until it restarts. Default is `DEFAULT_KEEPALIVE_MS`, which is 5s.
   */
  readonly keepaliveMs?: number;
  readonly maxFrameBytes?: number;
  /** A packet or a frame that went nowhere, for a log a person reads on a device. */
  readonly onDropped?: (why: string) => void;
}

/**
 * What a link across one access point moves, near enough (RFC-0012 §2). Nominal, and that is the
 * point: the scorer needs the *ratio* to a radio rather than a measurement, and being three
 * orders of magnitude above BLE is the whole of what puts a snapshot here instead of there.
 */
export const LAN_BANDWIDTH_BPS = 20_000_000;

export const DEFAULT_ANNOUNCE_EVERY_MS = 2_000;
/** Everybody is linked to everybody up to nine devices, and past that a note goes over a few. */
export const DEFAULT_LAN_LINKS = 8;
export function lan(options: LanOptions): Transport {
  const { network, id: room } = options;
  // outside anything async: a room id that will not fit is a wiring mistake, and every
  // announcement this adapter ever sends would fail on it
  if (new TextEncoder().encode(room).length > MAX_ROOM_BYTES)
    panic(`the room id "${room}" does not fit in an announcement (${MAX_ROOM_BYTES} bytes)`);
  const links = createLinks();
  const drop = (why: string) => options.onDropped?.(why);
  let condition: TransportCondition = "ok";
  const most = options.maxLinks ?? DEFAULT_LAN_LINKS;
  let how: Search = "look";
  /** Announces as often as {@link how} says, from now. */
  let pace = (): void => undefined;
  let stopAnnouncing = (): void => undefined;
  let choosing: ReturnType<typeof createChoosing> | undefined;
  /** Assigned by `open`, because everything it drops and re-announces belongs to that run. */
  let wake = (): void => undefined;

  const transport = createFrameTransport({
    name: options.name ?? "lan",
    kind: "lan",
    condition: () => condition,
    ...omitUndefined({ onDropped: options.onDropped }),
    /**
     * Direct and wide: a device across the room with no server in the path. Not `costly` — the
     * Wi-Fi radio is already up for everything else the device is doing.
     */
    route: () => ({ direct: true, bandwidthBps: LAN_BANDWIDTH_BPS }),
    open: async (ctx, _attach, upgrade, mayDial) => {
      const self = ctx.identity.peerId;
      /**
       * A peer that will not accept a connection announces itself every couple of seconds, and
       * dialling each announcement spends this device on a link that is not going to open.
       */
      const backoff = createBackoff();
      const seen = createDiscovery<LanAddress>(
        options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs },
      );
      /**
       * Everything this device holds is dropped and discovery starts again, because something
       * outside knows the network moved (`Transport.wake`).
       *
       * Unconditional, and that is the point: a connection is bound to the interface it was
       * opened on, so a network that changed under this device has orphaned every one of them —
       * and an orphaned socket is indistinguishable from a healthy idle one until a deadline
       * says otherwise. Waiting out that deadline is the ~37 seconds this exists to skip. The
       * backoff goes with them: a delay earned while the network was gone is not a delay a
       * network that just came back should serve.
       */
      wake = () => {
        for (const peer of links.drop()) backoff.forget(peer);
        beacon.say(); // found now, rather than one announcement from now
      };

      const dialler = createDialler({
        mayDial,
        backoff,
        connect: (address) => network.dial(address),
        opened: (stream, peer) => {
          condition = "ok";
          links.hold(stream, peer);
        },
        failed: (peer, why) => {
          // its next announcement is a fresh sighting; backoff decides if it dials
          seen.forget(peer);
          if (why === undefined) return;
          condition = "connecting-failed";
          drop(`could not dial ${peer.slice(0, 8)}: ${why}`);
        },
      });

      const choose = createChoosing({
        backoff,
        changed: () => beacon.say(),
        dial: (peer, address) => void dialler.dial(peer, address),
        linkedTo: (peer) => links.includes(peer) || dialler.busy(peer),
        links: () => links.count() + dialler.running(),
        most,
        self,
        spreadMs: options.spreadMs,
      });
      links.begin({
        counted: choose.counted,
        drop,
        ended: (peer, signed) => {
          // stop knowing the peer too: otherwise its next announcement reads as one already seen
          // and nothing re-dials, so the device is gone until the process restarts
          seen.forget(peer);
          // before anybody was proven: the other one had no place, or did not answer
          if (!signed) backoff.failed(peer);
        },
        keepaliveMs: options.keepaliveMs,
        maxFrameBytes: options.maxFrameBytes,
        probe: () => transport.resync?.(),
        refused: backoff.failed,
        sessions: ctx.sessions !== undefined,
        upgrade,
      });
      choosing = choose;

      network.onConnection((stream) => {
        // one more than is kept: it may be somebody who has nobody, for whom another one goes
        if (links.count() > most) return stream.close();
        // whoever dialled is a peer we have not named: the handshake names it, or nothing does
        links.hold(stream);
      });

      network.onAnnouncement((bytes, from) => {
        const heard = readAnnouncement(bytes);
        if (heard === undefined) return; // somebody else's protocol, on a group we share
        if (heard.room !== room) return; // another app on the same access point, not our mesh
        if (heard.peer === self) return; // our own announcement, reflected back by the group
        // the host is where the datagram came from, not what it claimed: one of the two is cheap to forge
        const isNew = seen.sighted(heard.peer, { host: from.host, port: heard.port });
        // it looks for somebody, and this device says so only now and then: it is answered at once
        if (isNew && how === "wait") beacon.say();
        choose.heard(heard.peer, { host: from.host, port: heard.port }, heard.need);
      });

      const beacon = createBeacon({
        often: options.announceEveryMs ?? DEFAULT_ANNOUNCE_EVERY_MS,
        announce: () =>
          network.announce(announcement(self, room, network.address().port, choose.need())),
        said: (failed) => {
          condition = failed === undefined ? "ok" : "discovery-failed";
          if (failed !== undefined) drop(`the announcement did not leave: ${failed}`);
          // peers that went quiet and hold no link are forgotten, so a re-announcement is new again
          for (const gone of seen.lost(links.includes)) {
            backoff.forget(gone);
            choose.gone(gone);
          }
        },
      });
      stopAnnouncing = beacon.stop;
      pace = () => beacon.pace(how);
      pace();
    },
    close: async () => {
      stopAnnouncing();
      choosing?.stop();
      links.end();
      const stopped = await Result.tryPromise({
        try: () => network.close(),
        catch: (cause) => cause,
      });
      if (stopped.isErr()) drop(`the network did not shut down cleanly: ${String(stopped.error)}`);
    },
  });

  return {
    ...transport,
    search: (next) => {
      if (next === how) return;
      how = next;
      pace();
    },
    /**
     * The peers with an open session on this network (E28). Only those the handshake proved: a
     * link that has been dialled but has not finished its session is absent, which is correct —
     * it cannot carry a frame yet either.
     */
    reaches: links.reached,
    /** See `wake` in `open`: drop every connection and start from an announcement. */
    wake: () => wake(),
    /**
     * An access point carries many links and does not degrade at the seventh. A room of devices does:
     * two hundred that are all linked to each other are twenty thousand connections, over each of
     * which every one says where it stands after every note. A few links each carry a note as far.
     */
    maxLinks: () => most,
    unlinked: () => choosing?.others() ?? 0,
    hears: () => choosing?.all() ?? [],
    drop: (peer) => void links.drop(peer),
  };
}
