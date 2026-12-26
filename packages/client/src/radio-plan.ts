import type { Engine, Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { LinkEvent, Search, Transport } from "@syncmesh/transport";

import type { BatterySetting, Phone, PhoneState, Taste } from "./battery.js";
import type { Direct, RaiseRequest, Want } from "./direct.js";

import { PLUGGED_IN, TASTE } from "./battery.js";
import { divide } from "./radio-division.js";
import { createRaised } from "./radios-on.js";

/**
 * A job for each radio.
 *
 * A radio has no single cost: it waits, is switched on, stays linked and sends, each at its own
 * price. Bluetooth waits cheaply and is dear for a big file, because it sends for so long. Wi-Fi
 * between two phones is dear to wait with, and cheap for each megabyte. So the cheap one waits all
 * day, and a dear one is switched on, on both devices, when something waits that is worth it, and
 * off again after.
 *
 * What it goes by is measured: how fast the links are, and how long a radio took to come up before.
 */

/** A search for the same kind of reason is not begun again sooner. */
const LOOK_AGAIN_MS = 30_000;
/** The radios as the mesh runs them. */
export interface RunningRadios {
  readonly list: () => readonly Transport[];
  readonly onLinkEvent: (listener: (event: LinkEvent) => void) => Unsubscribe;
}

export interface RadioPlanDeps {
  readonly direct: Direct;
  /** Says when something of this device's own was written. */
  readonly engine: Pick<Engine, "onOutbound">;
  readonly self: PeerId;
  readonly battery: Pick<BatterySetting, "get" | "subscribe">;
  readonly phone?: Phone | undefined;
}

export function createRadioPlan(deps: RadioPlanDeps) {
  const { direct, battery } = deps;
  const phone = (): PhoneState => deps.phone?.get() ?? PLUGGED_IN;
  const taste = (): Taste => TASTE[phone().saver ? "save" : battery.get()];
  const told = new Map<Transport, Search>();
  let looking: ReturnType<typeof setTimeout> | undefined;
  let holding: ReturnType<typeof setTimeout> | undefined;
  let lookedAt = -Infinity;
  let stopped = false;
  /** In the set and not opened yet, which is before there is a set to ask. */
  const coming = new Set<Transport>();
  let running: RunningRadios | undefined;
  const transports = (): readonly Transport[] => [
    ...new Set([...(running?.list() ?? []), ...coming]),
  ];

  const tell = (transport: Transport, how: Search): void => {
    if (told.get(transport) === how) return;
    told.set(transport, how);
    transport.search?.(how);
  };
  /** What each radio does now, after anything changed. */
  const assign = (): void => {
    if (stopped) return;
    const { waiting, dear } = divide(transports());
    for (const each of waiting) tell(each, looking === undefined ? "wait" : "look");
    const eager = taste() === TASTE.fast && phone().inFront;
    for (const each of dear) if (!raised.has(each)) tell(each, eager ? "wait" : "off");
  };

  /** Searches hard for a moment: there is a reason to think that somebody is there, or is wanted. */
  const look = (): void => {
    if (stopped || performance.now() - lookedAt < LOOK_AGAIN_MS) return;
    lookedAt = performance.now();
    clearTimeout(looking);
    looking = setTimeout(() => {
      looking = undefined;
      assign();
    }, taste().lookMs);
    assign();
  };

  const on = createRaised({ direct, tell, assign, onGaveUp: () => weigh() });
  const { raised } = on;

  /** The dear radio that is worth it for what one device has, if there is one. */
  const worthIt = (from: PeerId, theirs: readonly Want[]): Transport | undefined => {
    const bytes = theirs.reduce((sum, want) => sum + want.bytes, 0);
    const alone = (bytes * 8000) / Math.max(direct.bandwidth(from) ?? 0, 1);
    const able = divide(transports())
      .dear.filter((each) => !raised.has(each))
      .map((transport) => ({ transport, takes: on.takes(transport, from) ?? Infinity }))
      .filter(({ takes }) => alone > taste().worth * takes)
      .sort((x, y) => x.takes - y.takes)
      .map(({ transport }) => transport);
    const quiet = able.find(({ asksOwner }) => asksOwner !== true);
    // nobody is asked anything for a file they do not wait for
    if (quiet !== undefined || !phone().inFront || !theirs.some((want) => want.awaited()))
      return quiet;
    return able[0];
  };

  /** Whether what waits is worth a dear radio, and whether one that is on still is. */
  const weigh = (): void => {
    if (stopped) return;
    clearTimeout(holding);
    const wanted = direct.wanted();
    const peers = direct.peers();
    const own = [...raised].filter(([, held]) => !held.byPeer);
    if (wanted.length === 0) {
      holding = setTimeout(() => {
        for (const [transport, held] of raised) if (!held.byPeer) on.lower(transport);
      }, taste().holdMs);
      return;
    }
    if (peers.length === 0) return look();
    const { inFront, charging } = phone();
    // nobody waits for it, and it would run the battery down: it keeps until somebody does
    if (!inFront && !charging) return;
    const waitsFor = (peer: PeerId) => wanted.filter(({ from }) => from === peer);
    // one at a time, for one device at a time: the next one's turn comes when this one is done
    if (own.some(([, held]) => waitsFor(held.peer).length > 0)) return;
    for (const [transport] of own) on.lower(transport);
    for (const peer of peers) {
      const transport = worthIt(peer, waitsFor(peer));
      if (transport !== undefined) return on.askFor(transport, peer);
    }
  };

  /** Another device wants one of this device's radios, or has none for it. */
  const asked = ({ from, name, invitation, declined }: RaiseRequest): void => {
    if (stopped) return;
    const transport = transports().find((each) => each.name === name);
    if (declined === true) return transport === undefined ? undefined : on.declined(transport);
    const { saver, inFront, charging } = phone();
    const unwilling = saver && !inFront && !charging;
    // its owner would be asked, and does not see it
    const unseen = transport?.asksOwner === true && invitation !== undefined && !inFront;
    if (transport?.search === undefined || unwilling || unseen) return direct.decline(from, name);
    on.asked(transport, from, deps.self, invitation);
  };

  const linkChanged = ({ kind, transport: name }: LinkEvent): void => {
    if (kind !== "proven" && kind !== "closed") return;
    const transport = transports().find((each) => each.name === name);
    if (transport === undefined) return;
    const held = raised.get(transport);
    if (kind === "proven") {
      if (held !== undefined) on.linked(name, held);
      return weigh();
    }
    // said just before the link is taken out of its transport's own list
    queueMicrotask(() => {
      const { size } = transport.reaches?.() ?? new Set();
      // the device that asked for it is done with it
      if (held?.byPeer === true && held.linked && size === 0) on.lower(transport);
      else if (held === undefined && transport.search !== undefined) look();
    });
  };

  const offs = [
    direct.onWanted(weigh),
    direct.onRaise(asked),
    // nobody answers over anything: somebody may be there over another radio
    direct.onSilent(() => {
      if (direct.peers().every((peer) => !direct.bandwidth(peer))) look();
    }),
    deps.engine.onOutbound(() => {
      if (direct.peers().length === 0) look();
    }),
    battery.subscribe(assign),
    deps.phone?.subscribe(() => {
      if (phone().inFront) look();
      assign();
      weigh();
    }),
  ];

  return {
    /** Before a radio is opened: a dear one is not opened at all, where another one waits. */
    prepare: (transport: Transport): void => {
      if (transport.search === undefined) return;
      coming.add(transport);
      const { waiting } = divide(transports());
      if (looking === undefined && lookedAt === -Infinity) look();
      tell(transport, waiting.includes(transport) ? "look" : "off");
      // the newcomer may be what the others were waiting in place of
      assign();
    },
    /** The set runs: from here on it is asked what is in it, and what becomes of its links. */
    follow: <R extends RunningRadios>(radios: R): R => {
      running = radios;
      coming.clear();
      offs.push(radios.onLinkEvent(linkChanged));
      return radios;
    },
    stop: (): void => {
      stopped = true;
      for (const off of offs) off?.();
      clearTimeout(looking);
      clearTimeout(holding);
      on.stop();
    },
  };
}
