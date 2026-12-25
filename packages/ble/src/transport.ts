import type { PeerId } from "@syncmesh/kernel";
import type { Transport, TransportContext } from "@syncmesh/transport";

import { omitUndefined } from "@syncmesh/result";
import { DEFAULT_KEEPALIVE_MS, createBackoff, createFrameTransport } from "@syncmesh/transport";

import type { Held } from "./held.js";
import type { BleRadio, Unsubscribe } from "./radio.js";
import type { BleSighting } from "./sighting.js";

import { carrying } from "./carrying.js";
import { discovery } from "./dial.js";
import { createChecks, createDials, dropPeer, hearLinks, linkDeadline } from "./held.js";
import { createLane } from "./lane.js";
import { createPower, createRestart, createTurns, stopRadio } from "./lifecycle.js";
import { createLooking } from "./looking.js";
import { openLink, type LinkEnds, type LinkFates } from "./open-link.js";
import { notifyLimit } from "./radio.js";
import { createJudge } from "./sighting.js";

/**
 * BLE as a `FrameTransport`.
 *
 * Both roles run at once, because a phone-to-phone mesh needs both in one process: this device
 * advertises so it can be found and scans so it can find. Which role carries a given link is
 * decided by {@link shouldDial} and nothing else, so exactly one end connects and the other
 * waits to be written to.
 *
 * Everything above a link is the bridge's: grants, cursors, the gap rule, resync. This file owns
 * only what is true of a radio — who is nearby, who dials, and where an arriving packet belongs.
 *
 * Every link is encrypted, with no setting that says otherwise: what the bridge is handed is
 * always a {@link secureLink}, so a peer that will not do the handshake gets nothing across.
 */

export interface BleOptions {
  readonly radio: BleRadio;
  /** The GATT service and characteristic both ends agree on; ours by convention, yours by config. */
  readonly serviceUuid: string;
  readonly characteristicUuid: string;
  /** How long a peer stays known after its last advertisement. */
  readonly ttlMs?: number;
  /**
   * How often a quiet link is prodded; it is hung up on at {@link SILENCE_FACTOR} times this.
   *
   * **A radio needs this more than a socket does, not less.** Cycling one phone's Bluetooth tells
   * that phone everything and its neighbour nothing at all — no disconnect, no close — so the
   * neighbour holds a session keyed to an ephemeral secret that no longer exists, refuses to
   * re-dial a peer it believes it already has, and stays that way for as long as both handsets are
   * switched on. Recovering the adapter that cycled does not reach the one that did not.
   */
  readonly keepaliveMs?: number;
  /** What to ask for; the platform answers with what it got, which is what sizing uses. */
  readonly mtu?: number;
  readonly name?: string;
  /** A packet or a frame that went nowhere, for a log a person reads on a device. */
  readonly onDropped?: (why: string) => void;
  /**
   * Every advertisement judged, and the rung that judged it (`./sighting.ts`).
   *
   * **Not a drop.** Four of the six verdicts are this medium working: a peer whose turn it is to
   * dial, one already known, one backing off, our own advertisement coming back. What this
   * answers is the question a device cannot answer from outside — *why is nobody finding
   * anybody* — which until it existed reported as six silent returns and a transport calling
   * itself `ok`.
   *
   * Called per scan result, and a peer advertises about once a second: report a **change** of
   * verdict, never every one.
   */
  readonly onSighting?: (sighting: BleSighting) => void;
  /**
   * Concurrent links this radio sustains. Raising it does not give the controller more capacity;
   * it gives you more links that all work worse. Present because a controller is not one number
   * across every phone, not because an app has a view.
   */
  readonly maxLinks?: number;
  /** Within how long the devices of a room dial one that has a place; 600 ms where nothing is said. */
  readonly spreadMs?: number;
  /** How often it is looked at who holds something else (`islands.ts`), and how often what this one holds is said. */
  readonly tickMs?: number;
  readonly markMs?: number;
  /** How long this device is called the same in the air, about; a quarter of an hour. */
  readonly renameMs?: number;
  /** What its name in the air is mixed with, new each time; random where nothing is said. */
  readonly salt?: () => Uint8Array;
  /**
   * The fleet this device belongs to, advertised in four bytes so a stranger's phone can be
   * refused **before** a connection is spent (book ch. 17).
   *
   * This is the only cheap refusal BLE can make. Ten bytes of advertisement cannot name a peer,
   * and a prefix of one cannot be refused on without closing the join corridor — but a group
   * can, because one of ours carries it from config before it carries any credential.
   *
   * **An optimization, not a security control**, exactly as it is on every other medium: anyone
   * can put any four bytes in the air, and everything that reaches a link still faces the grant
   * and the `allow` rules. What it saves is a connection, a subscription and a handshake.
   */
  readonly group?: string;
}

/** What a BLE controller sustains before throughput and latency degrade across every link. */
export const DEFAULT_MAX_LINKS = 6;

export { DEFAULT_MTU } from "./held.js";

/**
 * What a BLE link moves once the stack's overhead is paid, near enough (RFC-0012 §2). Nominal,
 * and that is the point: the scorer needs the *ratio* to a wide link rather than a measurement,
 * and being two orders of magnitude below one is the whole of what keeps a snapshot off the
 * radio without anyone having to name BLE inside the scorer.
 */
const BLE_BANDWIDTH_BPS = 24_000;

export function bleTransport(options: BleOptions): Transport {
  const { radio, serviceUuid, characteristicUuid } = options;
  const held = new Map<string, Held>();
  const byConnection = new Map<string, string>();
  /**
   * The peer on each link, by the hint the radio knows it by — and only once the handshake has
   * proved it. An advertisement's hint is a lossy derivation of a peer id and anyone can put one
   * in the air, so claiming to reach a peer on the strength of one would be routing a frame at a
   * signature nobody checked (E28).
   */
  const proven = new Map<string, PeerId>();
  let drop = (why: string): void => options.onDropped?.(why);
  let notifySize = notifyLimit(undefined);
  let aware = false;
  const looking = createLooking(radio, serviceUuid, (why) => drop(why));
  /** Has every link of this radio asked whether it still carries. */
  const checks = createChecks();

  /**
   * Forgets a link, and the peer with it.
   *
   * Dropping the link alone would leave discovery still holding the hint, so the peer's next
   * advertisement reads as one it has already seen and nothing re-dials — the device would be
   * gone until the process restarted. A link ending is exactly the moment to stop knowing it.
   */
  const seen = discovery(omitUndefined({ ttlMs: options.ttlMs }));
  let closeLink = (hint: string, _why?: string): void => void hint;
  /** Holds the two reasons to restart to one at a time. See {@link createRestart}. */
  const restart = createRestart<TransportContext>();
  const turns = createTurns();
  const power = createPower(radio);
  const working = carrying(proven, options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS);

  /**
   * What `open` was called with, kept so the radio coming back can repeat it.
   *
   * A transport is opened once, by the mesh, with a context it never hands out again. When the
   * adapter is switched off the OS tears down scanning and advertising underneath us and there is
   * no second `open` coming — so recovering means re-running what `open` did, which means having
   * kept what it was called with.
   */
  let reopen: (() => Promise<void>) | undefined;
  /**
   * Everything this `open` left running: what it subscribed to on the radio, and the link
   * deadline's timer. Dropped when it closes.
   *
   * **A transport that restarts subscribes again, and the platform keeps both.** Recovering from
   * an adapter that cycled means running `open` a second time (see `reopen`), and every
   * subscription the first one made was still live — so one write arrived twice, the second copy
   * landing on a session that had already opened the first as a hello and could only report
   * `not a sealed frame`. Two restarts made it three copies. The links looked established, every
   * `reaches()` claimed its peers, and nothing crossed.
   */
  let listening: Unsubscribe[] = [];

  const transport = createFrameTransport({
    name: options.name ?? "ble",
    kind: "ble",
    ...omitUndefined({ onDropped: options.onDropped }),
    /**
     * Direct — a phone two metres away with no server in the path — and narrow. Not `costly`:
     * low energy is the whole of what BLE is, which is why presence may ride it where an
     * expensive radio would refuse the same frame.
     */
    condition: () => (power.isOff() ? "radio-off" : undefined),
    route: () => ({ direct: true, bandwidthBps: BLE_BANDWIDTH_BPS }),
    open: (ctx, _attach, upgrade, _mayDial, dropped) =>
      turns.open(async (current) => {
        drop = dropped;
        aware = ctx.neighbourhood !== undefined;
        reopen = () => restart(transport, ctx);
        const back = (): void => void reopen?.().catch((cause: unknown) => drop(String(cause)));
        listening.push(power.watch(back));
        // switched off, it opens as soon as it is switched on, and is no radio that failed
        if ((await power.ask()) === "poweredOff" || !current()) return;
        /**
         * A peer that will not connect is re-advertised every second or so, and dialling each
         * sighting spends the controller on a link that is not going to open. Keyed by hint,
         * because a dial that fails has not proved a peer id to key by.
         */
        const backoff = createBackoff();
        const lane = createLane();
        const dials = createDials(options, lane);
        /**
         * Where the mesh keeps one session per peer, that asks a proven link by itself, and a quiet
         * one hardly ever: this deadline is then for a link nobody has proven yet.
         */
        const alive = linkDeadline(options, {
          drop,
          close: (hint, why) => closeLink(hint, why),
          probe: () => transport.resync?.(),
          working,
        });
        seen.forgetAll();
        let dialling = 0;
        const air = createJudge(ctx.identity.peerId, options, {
          backoff,
          linked: () => proven.values(),
          links: () => held.size + dialling,
          most: options.maxLinks ?? DEFAULT_MAX_LINKS,
          ask: (hint) => void dial(hint, true),
          hood: ctx.neighbourhood,
          release: (peer) => dropPeer(proven, peer, closeLink),
          say: looking.say,
          seen,
        });
        listening.push(alive.stop, air.stop);

        closeLink = (hint, why) => {
          const link = held.get(hint);
          if (link === undefined) return;
          held.delete(hint);
          proven.delete(hint);
          if (link.connectionId !== undefined) byConnection.delete(link.connectionId);
          seen.forget(hint);
          alive.forget(hint);
          link.session.close(why);
          air.counted();
        };

        const fates: LinkFates = {
          checks,
          drop,
          end: (hint, why) => closeLink(hint, why),
          // turned away before it was a link: the next one in the air is asked first
          failed: (hint) => void (proven.has(hint) || backoff.failed(hint)),
          notifySize: () => notifySize,
          proven: (hint, peer) => {
            proven.set(hint, peer);
            // the mesh keeps a session per peer that asks a proven link by itself, and seldom
            if (ctx.sessions !== undefined) alive.release(hint);
          },
          refused: backoff.failed,
          upgrade,
        };
        /** Opens a link, remembered under the hint the radio knows its peer by. */
        const hold = (hint: string, ends: LinkEnds): Held => {
          const entry = openLink(hint, ends, options, fates);
          held.set(hint, entry);
          if (ends.connectionId !== undefined) byConnection.set(ends.connectionId, hint);
          air.counted();
          return entry;
        };

        const dial = async (hint: string, asked = false): Promise<void> => {
          const opened = await dials(() => {
            dialling = current() && (asked || air.looks()) ? 1 : 0;
            return dialling === 1 ? seen.peripheralFor(hint) : undefined;
          });
          dialling = 0;
          if (opened === undefined) return seen.forget(hint);
          if (opened.isErr()) {
            backoff.failed(hint);
            seen.forget(hint); // heard again, it is a fresh sighting; backoff decides if it dials
            return drop(`could not dial ${hint}: ${String(opened.error)}`);
          }
          backoff.succeeded(hint);
          // the MTU is known before the link exists, and has to be: the session's hello is the
          // first thing out, and a link built at the 20-byte floor would fragment it eleven ways
          hold(hint, opened.value);
          // The first write may vanish before the peripheral hears us. Start the deadline
          // now so this dial cannot suppress every later advertisement while awaiting a reply.
          alive.heard(hint);
        };

        await radio.publishServices({
          services: [{ uuid: serviceUuid, characteristics: [{ uuid: characteristicUuid }] }],
        });
        if (!current()) return;
        listening.push(
          radio.onScanResult((advert) => {
            const { hint, key, verdict } = air.judge(advert);
            options.onSighting?.({ hint, peripheralId: advert.peripheralId, verdict });
            if (verdict === "dialling" || verdict === "dialling-unnamed") void dial(key);
          }),
          ...hearLinks(radio, {
            options,
            held,
            byConnection,
            drop,
            alive,
            hold: (hint, central) => hold(hint, { central }),
            // one more than it keeps: it may be somebody who has nobody, for whom another one goes
            hasPlace: () => held.size <= (options.maxLinks ?? DEFAULT_MAX_LINKS),
            close: (hint, why) => closeLink(hint, why),
            notifies: (bytes) => (notifySize = bytes),
          }),
        );
        // after the listeners: what is already in the air arrives as soon as the scan starts
        await looking.open(air.says(), lane);
      }),
    close: async () => {
      turns.close();
      looking.close();
      // before the links, and unconditionally: a restart re-subscribes, and a listener left
      // behind by the previous `open` delivers every packet a second time
      for (const off of listening) off();
      listening = [];
      for (const [, entry] of held) entry.session.close();
      held.clear();
      byConnection.clear();
      proven.clear(); // a stopped radio reaches nobody, whatever it proved while it was up
      working.forget();
      // a radio that will not stop is already gone; there is nobody left to report it to
      const stopped = await stopRadio(radio);
      if (stopped.isErr()) drop(`the radio did not shut down cleanly: ${String(stopped.error)}`);
    },
  });

  return {
    ...transport,
    /** An iPhone hears this too and keeps its own pace: there it is only on or off. */
    search: looking.search,
    /**
     * The peers with an open session on this radio (E28), so a frame addressed to one of them
     * can be routed here instead of broadcast everywhere.
     *
     * Only peers the handshake proved. A link that has been dialled but has not finished its
     * session is absent, which is correct: it cannot carry a frame yet either.
     */
    reaches: () => new Set(proven.values()),
    /**
     * What the controller sustains before every link degrades, not what any one link costs.
     * RFC-0012 §1's figure, and the reason it is declared here rather than configured: an app
     * that could raise it would be raising it on a radio that cannot honour the number.
     */
    maxLinks: () => options.maxLinks ?? DEFAULT_MAX_LINKS,
    /**
     * Closes one peer's link, by the hint the radio knows it by. `close` forgets the peer with
     * it, so the next advertisement is a fresh sighting rather than one discovery has already
     * seen — which is what makes a dropped peer re-dialable rather than banished.
     */
    drop: (peer) => dropPeer(proven, peer, closeLink),
    // one that knows who is cut off looks for them, and has no need to mix links for it
    unlinked: () => (aware ? 0 : seen.others((hint) => held.has(hint))),
    /**
     * Look for peers again, because something says that they may be there.
     *
     * A radio that says when its adapter comes back is never restarted for this: that takes down
     * every link and every dial under way, and tells the other side nothing. Each link is asked
     * whether it still carries, and the search begins again. One that cannot say so is restarted
     * where it holds no link, because its adapter may have been off, and that ends the search.
     */
    wake: () => {
      if (turns.opening() || working.recently()) return;
      if (checks.askAll() || radio.onAdapterStateChanged !== undefined) return looking.again();
      void reopen?.().catch((cause: unknown) => drop(`it would not restart: ${String(cause)}`));
    },
  };
}
