import type { Direct } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { FileStore } from "@syncmesh/storage";

import { FILE_PART } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { decodeCbor, encodeCbor, isSafeNonNegative } from "@syncmesh/wire";

/** The three things two devices say about a file: asking for a part, a part, and having none. */
const ASK = 0;
const PART = 1;
const NONE = 2;

/** Past this a link is too slow for a large file: Bluetooth is, and every network is not. */
const FAST = 1_000_000;
/** The largest file sent over a slow link that nobody waits for. */
const SMALL = 1024 * 1024;
const SLOW_PART = 16 * 1024;
/** How many parts are under way at once. On a slow link a note waits behind them. */
const AHEAD = 6;
const SLOW_AHEAD = 2;

/** A part not here after this long, with nothing else coming either, is asked for again. */
const QUIET = Temporal.Duration.from({ seconds: 1 });
const PATIENCE = Temporal.Duration.from({ seconds: 20 });

/** What one device got from another: the next part, that it has none, or nothing at all. */
type Got = { readonly bytes: Uint8Array } | "none" | undefined;

export interface PeerLineDeps {
  readonly direct: Direct;
  /**
   * What a device is read out of a file it asks for by the name it travels under in a partition;
   * nothing where it does not belong there, or this device did not have the file there.
   */
  readonly find: (peer: PeerId, name: string, partition: string) => FileStore["read"] | undefined;
}

/**
 * Files between two devices linked to each other, with no server between: whoever wants one asks
 * for it a part at a time, so a transfer goes on where it stopped and never holds up a row.
 */
export function openPeerLine({ direct, find }: PeerLineDeps) {
  const waiting = new Map<string, (got: Got) => void>();
  /** The same questions as they were asked, for a link that died with one on it. */
  const open = new Map<string, () => void>();
  /** When each device last handed over anything of a file. */
  const heard = new Map<string, number>();
  const offRerouted = direct.onRerouted((peer) => {
    for (const [name, again] of open) if (name.startsWith(`${peer} `)) again();
  });
  const slot = (peer: PeerId, hash: string, at: number): string => `${peer} ${hash} ${at}`;

  const off = direct.onMessage(({ from, wire }) => {
    const said = decodeCbor(wire).unwrapOr(undefined);
    if (!Array.isArray(said)) return;
    const [kind, hash, third, fourth, fifth] = said;
    if (kind !== ASK) heard.set(from, performance.now());
    /* oxlint-disable anti-slop/no-runtime-typeof -- another device's message, read field by field */
    if (typeof hash !== "string") return;
    if (kind === ASK && typeof third === "string" && isSafeNonNegative(fourth)) {
      const length = isSafeNonNegative(fifth) ? Math.min(fifth, FILE_PART) : SLOW_PART;
      const read = find(from, hash, third);
      if (read === undefined) {
        direct.send(from, encodeCbor([NONE, hash, fourth]));
        return;
      }
      void read(hash, fourth, length)
        .then((part) => direct.send(from, encodeCbor([PART, hash, fourth, part])))
        .catch(() => direct.send(from, encodeCbor([NONE, hash, fourth])));
      return;
    }
    if (!isSafeNonNegative(third)) return;
    /* oxlint-enable anti-slop/no-runtime-typeof */
    const settle = waiting.get(slot(from, hash, third));
    if (kind === NONE) settle?.("none");
    else if (kind === PART && fourth instanceof Uint8Array) settle?.({ bytes: fourth });
  });

  const ask = (
    peer: PeerId,
    hash: string,
    partition: string,
    at: number,
    most?: number,
  ): Promise<Got> =>
    new Promise((resolve) => {
      const name = slot(peer, hash, at);
      let stop = (): void => undefined;
      const timer = setTimeout(() => settle(undefined), PATIENCE.total("milliseconds"));
      const settle = (got: Got): void => {
        clearTimeout(timer);
        stop();
        waiting.delete(name);
        open.delete(name);
        resolve(got);
      };
      waiting.set(name, settle);
      const length = most ?? part(peer);
      const send = (): void => {
        if (!direct.send(peer, encodeCbor([ASK, hash, partition, at, length]))) settle(undefined);
      };
      open.set(name, send);
      send();
      const quiet = QUIET.total("milliseconds");
      let asked = performance.now();
      const again = setInterval(() => {
        const since = performance.now() - Math.max(asked, heard.get(peer) ?? 0);
        if (since < quiet) return;
        asked = performance.now();
        send();
      }, quiet / 4);
      stop = () => clearInterval(again);
    });

  /** How much is asked for at once over the link there is now. */
  const part = (peer: PeerId): number =>
    (direct.bandwidth(peer) ?? 0) >= FAST ? FILE_PART : SLOW_PART;

  /** Whether a file may use the link there is: a slow one is kept for what is small, or waited for. */
  const suits = (peer: PeerId, size: number, awaited: boolean): boolean =>
    awaited || size <= SMALL || (direct.bandwidth(peer) ?? 0) >= FAST;

  return {
    /** The devices in reach a file of this size may come from, the fastest link first. */
    near: (size: number, awaited: boolean) => {
      const reached = direct
        .peers()
        .map((peer) => ({ peer, bandwidth: direct.bandwidth(peer) ?? 0 }))
        .sort((a, b) => b.bandwidth - a.bandwidth)
        .map(({ peer }) => peer);
      const able = reached.filter((peer) => suits(peer, size, awaited));
      return { peers: able, slow: reached.filter((peer) => !able.includes(peer)) };
    },
    suits,
    ask,
    part,
    ahead: (peer: PeerId): number => (part(peer) === FILE_PART ? AHEAD : SLOW_AHEAD),
    /** Whether a device has a file: one byte of it is asked for, whatever the link carries. */
    has: async (peer: PeerId, hash: string, partition: string): Promise<boolean> => {
      const got = await ask(peer, hash, partition, 0, 1);
      return got !== undefined && got !== "none" && got.bytes.byteLength > 0;
    },
    /** Says how much of a file waits to come from a device beside this one; nothing is none. */
    wants: (...want: Parameters<Direct["wants"]>): void => direct.wants(...want),
    close: (): void => {
      off();
      offRerouted();
      for (const settle of [...waiting.values()]) settle(undefined);
    },
  };
}

export type PeerLine = ReturnType<typeof openPeerLine>;
