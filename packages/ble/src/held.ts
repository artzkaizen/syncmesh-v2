import type { PeerId } from "@syncmesh/kernel";
import type { Upgraded } from "@syncmesh/transport";

import { Result, omitUndefined } from "@syncmesh/result";
import { createLiveness } from "@syncmesh/transport";

import type { carrying } from "./carrying.js";
import type { Lane } from "./lane.js";
import type { bleLink } from "./link.js";
import type { BleRadio, Unsubscribe } from "./radio.js";
import type { BleOptions } from "./transport.js";

import { turnAway } from "./link.js";
import { subscriberLimit } from "./radio.js";

export const DEFAULT_MTU = 517;

/** One peer's link and what the radio needs to find it again. */
export interface Held {
  /** The radio end, which takes packets in; the bridge never sees it. */
  readonly link: ReturnType<typeof bleLink>;
  /** The upgraded end, which is what was attached and what closing has to go through. */
  readonly session: Upgraded;
  readonly connectionId?: string | undefined;
}

/** Closes whichever link is holding this peer, by the hint the radio knows it by. */
export const dropPeer = (
  proven: ReadonlyMap<string, PeerId>,
  peer: PeerId,
  close: (hint: string, why: string) => void,
): void => {
  for (const [hint, id] of proven) if (id === peer) close(hint, "this device let go of the peer");
};

/** Closes every link: a stopped radio reaches nobody, whatever it proved while it was up. */
export const endLinks = (
  held: Map<string, Held>,
  ...known: readonly Pick<Map<string, unknown>, "clear">[]
): void => {
  for (const [, entry] of held) entry.session.close();
  for (const each of [held, ...known]) each.clear();
};

/** The one link nobody dialled, when the platform will not say which central wrote. */
const onlyInbound = (held: ReadonlyMap<string, Held>): string | undefined => {
  const inbound = [...held].filter(([, entry]) => entry.connectionId === undefined);
  return inbound.length === 1 ? inbound[0]?.[0] : undefined;
};

/**
 * A deadline per link, because on this medium silence is the only evidence of an ending.
 *
 * The adapter watch in `open` recovers *this* device when its own radio cycles. It cannot recover
 * the device on the other side, which was told nothing and is holding a link that ended without a
 * disconnect — and a peer this radio believes it is already linked to is one it will not dial when
 * the advertisement comes back. Reproduced in `one-radio-cycles.test.ts`: one handset toggled, and
 * the pair never converges again. That is why BLE needs this as much as a LAN stream does, despite
 * having an adapter callback a socket has no equivalent of.
 *
 * The prod is `resync`: the far side answers cursors with a digest, always, so a re-request is this
 * protocol's keepalive and the only frame both ends already handle. A busy link is never prodded —
 * anything arriving re-arms the deadline.
 */
export const linkDeadline = (
  options: BleOptions,
  on: {
    readonly drop: (why: string) => void;
    readonly close: (hint: string, why: string) => void;
    readonly probe: () => void;
    /** Where a proven link's packet is noted for `wake` (see {@link carrying}). */
    readonly working: ReturnType<typeof carrying>;
  },
) => {
  const deadline = createLiveness<string>({
    ...omitUndefined({ everyMs: options.keepaliveMs }),
    probe: on.probe,
    dead: (hint) => {
      const why = `${hint} went quiet and was hung up on`;
      on.drop(why);
      on.close(hint, why);
    },
  });
  return on.working.watching(deadline);
};

/**
 * Connect, find the characteristic, subscribe, and take whatever MTU we are given.
 *
 * Four platform calls that only ever run together: a connection without a subscription carries
 * nothing back, and an MTU learned after the link exists is learned too late — the session's
 * hello is the first thing out, and a link built at the 20-byte floor would fragment it eleven
 * ways. A failure is a value because a peer that will not connect is ordinary on this medium.
 */
const openConnection = (peripheralId: string, options: BleOptions) =>
  Result.tryPromise({
    try: async () => {
      const { radio, serviceUuid, characteristicUuid } = options;
      const connection = await radio.connect(peripheralId);
      try {
        await radio.discoverServices(connection.connectionId);
        await radio.subscribe(connection.connectionId, serviceUuid, characteristicUuid);
        const mtu =
          (await radio.requestMtu?.(connection.connectionId, options.mtu ?? DEFAULT_MTU)) ??
          connection.mtu;
        return { connectionId: connection.connectionId, mtu };
      } catch (cause) {
        await radio.disconnect(connection.connectionId).catch(() => undefined);
        throw cause;
      }
    },
    catch: (cause) => cause,
  });

/**
 * A device that has room is heard by a whole room at once. Each waits a moment of its own before it
 * dials, and by then most hear that the places are taken.
 */
const SPREAD_MS = 600;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Android has to be left alone for a moment after a dial that was called off. */
const REST_MS = 1000;

/**
 * Dials in the radio's own lane, and lets it rest after a dial that failed.
 *
 * `where` is read when its turn comes: the device may be called something else by then, or be gone.
 */
export const createDials =
  (options: BleOptions, lane: Lane) => async (where: () => string | undefined) => {
    const { spreadMs = SPREAD_MS } = options;
    if (spreadMs > 0) await pause(Math.random() * spreadMs);
    return lane(async () => {
      const peripheralId = where();
      if (peripheralId === undefined) return undefined;
      const opened = await openConnection(peripheralId, options);
      if (opened.isErr()) await pause(REST_MS);
      return opened;
    });
  };

/** What hearing a radio's links needs of the transport that holds them. */
export interface LinkEars {
  readonly held: ReadonlyMap<string, Held>;
  readonly byConnection: ReadonlyMap<string, string>;
  readonly drop: (why: string) => void;
  readonly alive: { readonly heard: (hint: string) => void };
  /** Makes the link of a central that wrote before anybody held it, and may say which it is. */
  readonly hold: (hint: string, central: string | undefined) => Held;
  readonly options: BleOptions;
  /** Whether there is a place for one more. */
  readonly hasPlace: () => boolean;
  readonly close: (hint: string, why: string) => void;
  readonly notifies: (bytes: number) => void;
}

/** Hands each packet that comes in to the link it belongs to, and each ending to whoever holds it. */
export const hearLinks = (radio: BleRadio, on: LinkEars): readonly Unsubscribe[] => {
  let subscribed: readonly string[] = [];
  return [
    radio.onCharacteristicValueChanged((event) => {
      const hint = on.byConnection.get(event.connectionId);
      if (hint === undefined) return on.drop("a notification arrived on no link of ours");
      // only a packet under this link's tag is this link alive: another central's
      // notification from the same peripheral says nothing about our session
      if (on.held.get(hint)?.link.accept(event.valueBase64) === true) on.alive.heard(hint);
    }),
    radio.onCharacteristicWriteRequested((event) => {
      // the dialled side: whoever wrote is the peer, and this is the first we hear of them.
      // A platform that does not name the central leaves one inbound link the only answer —
      // stated rather than guessed at, because guessing would cross two peers' frames
      const hint = event.centralId ?? onlyInbound(on.held);
      if (hint === undefined) return on.drop("a write arrived and no peer could be named for it");
      if (on.held.get(hint)?.link.isOver(event.valueBase64) === true)
        on.close(hint, "the other device connected again");
      if (!on.held.has(hint) && !on.hasPlace()) {
        const { centralId, valueBase64 } = event;
        return void (centralId !== undefined && turnAway(on.options, centralId, valueBase64));
      }
      const entry = on.held.get(hint) ?? on.hold(hint, event.centralId);
      if (entry.link.accept(event.valueBase64)) on.alive.heard(hint);
    }),
    // one number for every notification this peripheral sends, which is how the platform
    // reports it; a link reads it per send rather than holding a copy that could go stale
    radio.onSubscribersChanged((event) => {
      on.notifies(subscriberLimit(event.maximumUpdateValueLength));
      // one that listened and no longer does has hung up, and its link with it
      const gone = subscribed.filter((central) => !event.centralIds.includes(central));
      subscribed = event.centralIds;
      for (const central of gone)
        if (on.held.get(central)?.connectionId === undefined)
          on.close(central, "the other device stopped listening");
    }),
    radio.onConnectionStateChanged((event) => {
      if (event.state === "connected") return;
      const hint = on.byConnection.get(event.connectionId);
      if (hint !== undefined) on.close(hint, `the connection is ${event.state}`);
    }),
  ];
};

/** Has every link of one radio asked whether it still carries. */
export const createChecks = () => {
  const links = new Set<() => void>();
  return {
    subscribe: (check: () => void): Unsubscribe => {
      links.add(check);
      return () => void links.delete(check);
    },
    /** Whether there was any to ask. */
    askAll: (): boolean => {
      for (const check of links) check();
      return links.size > 0;
    },
  };
};
