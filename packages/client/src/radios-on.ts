import type { PeerId } from "@syncmesh/kernel";
import type { Search, Transport } from "@syncmesh/transport";

import { Result } from "@syncmesh/result";

import type { Direct } from "./direct.js";

/** How long a radio is thought to take to come up, before it ever did. */
const USUAL_MS = 5000;
/** Not up after this long, it is given up on, and not tried again with that device for a while. */
const GIVE_UP_MS = 25_000;
/** Where the owner of the phone is asked first, who takes a moment to answer. */
const OWNER_GIVE_UP_MS = 60_000;
const FIRST_REST_MS = 60_000;
const LAST_REST_MS = 3_600_000;

/** A dear radio that is on, and what it is on for. */
export interface Raised {
  readonly at: number;
  /** The device it is to reach. */
  readonly peer: PeerId;
  /** That device asked for it, and says when it is done by ending the link. */
  readonly byPeer: boolean;
  linked: boolean;
  /** This device opens something for the other to join, or joins what that one opened. */
  part?: "opens" | "joins" | undefined;
  close?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** The dear radios that are switched on, how long each takes to come up, and which are left alone. */
export function createRaised(deps: {
  readonly direct: Pick<Direct, "raise" | "decline">;
  readonly tell: (transport: Transport, how: Search) => void;
  /** Gives every radio its job again, after one was switched off. */
  readonly assign: () => void;
  /** One did not come up: another may be worth it now. */
  readonly onGaveUp: () => void;
}) {
  const { direct, tell, assign } = deps;
  const raised = new Map<Transport, Raised>();
  /** How long each took to come up, and until when one is left alone that did not, by device. */
  const usual = new Map<string, number>();
  const resting = new Map<string, { until: number; ms: number }>();
  const slot = (name: string, peer: PeerId): string => `${name} ${peer}`;

  const lower = (transport: Transport): void => {
    const held = raised.get(transport);
    if (held === undefined) return;
    raised.delete(transport);
    clearTimeout(held.timer);
    held.close?.();
    for (const peer of transport.reaches?.() ?? []) transport.drop?.(peer);
    assign();
  };
  const giveUp = (transport: Transport): void => {
    const held = raised.get(transport);
    if (held === undefined) return;
    if (!held.byPeer) {
      const name = slot(transport.name, held.peer);
      const ms = Math.min(LAST_REST_MS, (resting.get(name)?.ms ?? FIRST_REST_MS / 2) * 2);
      resting.set(name, { until: performance.now() + ms, ms });
    }
    lower(transport);
    if (!held.byPeer) deps.onGaveUp();
  };
  const raise = (transport: Transport, peer: PeerId, byPeer: boolean): Raised => {
    const held: Raised = { at: performance.now(), byPeer, linked: false, peer };
    const patience = transport.asksOwner === true ? OWNER_GIVE_UP_MS : GIVE_UP_MS;
    held.timer = setTimeout(() => {
      if (!held.linked) giveUp(transport);
    }, patience);
    raised.set(transport, held);
    tell(transport, "look");
    return held;
  };

  /** Opens something of this device's own for the other to join; whether it could. */
  const host = async (transport: Transport, held: Raised): Promise<boolean> => {
    held.part = "opens";
    const opened = await Result.tryPromise(async () => transport.host?.());
    const place = opened.unwrapOr(undefined);
    const wanted = raised.get(transport) === held && held.part === "opens";
    if (place === undefined) {
      if (wanted) held.part = undefined;
      return false;
    }
    if (wanted) {
      held.close = place.close;
      direct.raise(held.peer, transport.name, place.invitation);
    } else place.close();
    return true;
  };

  return {
    raised,
    lower,
    /**
     * Asks a device that has something for a radio. It is the one that opens where a radio has to be
     * opened: the one that joins may be asked by its phone, and its owner is who waits.
     */
    askFor: (transport: Transport, peer: PeerId): void => {
      raise(transport, peer, false);
      direct.raise(peer, transport.name);
    },
    /** A device asks this one for a radio, or invites it to what it opened. */
    asked: (transport: Transport, from: PeerId, self: PeerId, invitation?: Uint8Array): void => {
      const held = raised.get(transport) ?? raise(transport, from, true);
      const decline = (): void => {
        if (raised.get(transport) !== held) return;
        direct.decline(from, transport.name);
        giveUp(transport);
      };
      // one that has to be opened or joined takes one device at a time
      if (held.peer !== from)
        return void (transport.join !== undefined && direct.decline(from, transport.name));
      if (invitation === undefined) {
        void host(transport, held).then((could) => {
          // it may still join: the other one is told to open
          if (!could && transport.join !== undefined) direct.decline(from, transport.name);
        });
        return;
      }
      // both opened something: the one with the smaller id is joined, and the other lets go
      if (held.part === "opens" && self < from) return;
      held.close?.();
      held.part = "joins";
      void Result.tryPromise(async () => transport.join?.(invitation)).then((joined) => {
        const leave = joined.unwrapOr(undefined);
        if (leave === undefined) return decline();
        if (raised.get(transport) === held) held.close = leave;
        else leave();
      });
    },
    /** The other one cannot: this one opens where it can, and else the radio is not to be had. */
    declined: (transport: Transport): void => {
      const held = raised.get(transport);
      if (held === undefined || held.linked) return;
      if (held.byPeer) return lower(transport);
      if (held.part !== undefined) return giveUp(transport);
      void host(transport, held).then((could) => {
        if (!could && raised.get(transport) === held) giveUp(transport);
      });
    },
    /** How long it is expected to take; nothing while it is left alone, because it did not come up. */
    takes: ({ name, costs }: Transport, peer: PeerId): number | undefined =>
      (resting.get(slot(name, peer))?.until ?? 0) > performance.now()
        ? undefined
        : (usual.get(name) ?? costs?.raiseMs ?? USUAL_MS),
    /** It has its first link. */
    linked: (name: string, held: Raised): void => {
      if (held.linked) return;
      held.linked = true;
      const took = performance.now() - held.at;
      usual.set(name, 0.5 * (usual.get(name) ?? took) + 0.5 * took);
      resting.delete(slot(name, held.peer));
    },
    stop: (): void => {
      for (const held of raised.values()) {
        clearTimeout(held.timer);
        held.close?.();
      }
      raised.clear();
    },
  };
}
